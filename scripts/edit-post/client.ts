/**
 * Makes the text of the post editable in place. The page keeps its own undo
 * history, because browsers lose theirs when blocks are split or merged.
 */
import "./client.css";
import type { BlockState, FieldKey, PageBlock, Tree } from "./markdown.ts";
import type { DraftRequest, SessionData } from "./server.ts";

const API = "/__edit-post";
const CANDIDATES = "p, h1, h2, h3, h4, h5, h6, td, th, li, pre";
const BLOCKS = "p, h1, h2, h3, h4, h5, h6, ul, ol, pre, blockquote, table, div";
const FIELD_LABELS: Partial<Record<FieldKey, string>> = {
  description: "Description",
  audience: "Assumed audience",
};

interface Editable {
  key: string;
  kind: PageBlock["kind"];
  splitsInto: PageBlock["splitsInto"];
  sources: number[];
  /** The element with the text, and the element to add or remove. */
  el: HTMLElement;
  outer: HTMLElement;
  /** Null for a block that is not in the source. */
  original: Tree | null;
}

interface Snapshot {
  blocks: { key: string; sources: number[]; tree: Tree }[];
  caret: { key: string; offset: number } | null;
  isTyping: boolean;
  time: number;
}

const samePath = (a: string, b: string) =>
  a.replace(/\/$/, "") === b.replace(/\/$/, "");
const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const sameTree = (a: Tree, b: Tree) =>
  JSON.stringify(a).replaceAll("\u00a0", " ") ===
  JSON.stringify(b).replaceAll("\u00a0", " ");

function startEditor(session: SessionData, article: HTMLElement) {
  const editables = new Map<string, Editable>();
  const inlineElements = new Map<number, HTMLElement>();
  /** Highlighted code, to put back when an edit is undone. */
  const highlighted = new Map<string, Node[]>();
  let newBlocks = 0;

  // --- The page as data ------------------------------------------------------

  function readTree(node: Node): Tree {
    const tree: Tree = [];
    const add = (text: string) => {
      if (typeof tree.at(-1) === "string") tree[tree.length - 1] += text;
      else if (text) tree.push(text);
    };
    for (const child of node.childNodes) {
      if (child instanceof Text) {
        add(child.data);
      } else if (child instanceof HTMLElement) {
        const id = child.dataset.editId;
        if (id !== undefined) {
          const { atomic } = session.elements[Number(id)]!;
          tree.push({
            id: Number(id),
            children: atomic ? [] : readTree(child),
          });
        } else if (child.localName === "br") {
          if (child.nextSibling) add("\n");
        } else {
          add(child.textContent);
        }
      }
    }
    return tree;
  }

  const read = (item: Editable): Tree =>
    item.kind === "code"
      ? [item.el.textContent.replace(/\n$/, "")]
      : readTree(item.el);

  function build(tree: Tree): Node[] {
    return tree.map((node) => {
      if (typeof node === "string") return new Text(node);
      const original = inlineElements.get(node.id)!;
      const { atomic } = session.elements[node.id]!;
      const element = original.cloneNode(atomic) as HTMLElement;
      if (!atomic) element.append(...build(node.children));
      return element;
    });
  }

  function fill(item: Editable, tree: Tree) {
    const nodes =
      item.original && sameTree(tree, item.original)
        ? highlighted.get(item.key)?.map((node) => node.cloneNode(true))
        : undefined;
    item.el.replaceChildren(...(nodes ?? build(tree)));
    // `read` leaves out the last line break of code.
    if (item.kind === "code" && item.el.textContent.endsWith("\n")) {
      item.el.append("\n");
    }
  }

  /** The editable blocks on the page, in document order. */
  const current = () =>
    [...article.querySelectorAll<HTMLElement>("[data-edit-key]")].map((el) =>
      editables.get(el.dataset.editKey!)!,
    );

  const isChanged = (item: Editable) =>
    !item.original ||
    item.sources.length > 1 ||
    !sameTree(read(item), item.original);

  function toState(): BlockState[] {
    const shown = current();
    const gone = [...editables.values()].filter(
      (item) => item.original && !shown.includes(item),
    );
    return [
      ...gone.map(({ key, sources }) => ({ key, sources, isGone: true })),
      ...shown.map((item) => ({
        key: item.key,
        sources: item.sources,
        ...(isChanged(item) ? { tree: read(item) } : {}),
      })),
    ];
  }

  // --- Making blocks editable ------------------------------------------------

  function register(item: Editable) {
    const { el, key } = item;
    editables.set(key, item);
    el.dataset.editKey = key;
    el.contentEditable = "plaintext-only";
    if (el.contentEditable !== "plaintext-only") el.contentEditable = "true";
    if (item.kind === "code") el.spellcheck = false;
  }

  /** Links page elements to source elements. False if they do not match. */
  function pair(nodes: Node[], tree: Tree, found: [HTMLElement, number][]) {
    const elements = nodes.filter((node) => node instanceof HTMLElement);
    const items = tree.filter((node) => typeof node !== "string");
    const text = nodes
      .filter((node) => node instanceof Text)
      .map((node) => node.data);
    const source = tree.filter((node) => typeof node === "string");
    if (
      elements.length !== items.length ||
      collapse(text.join("")) !== collapse(source.join(""))
    ) {
      return false;
    }
    return elements.every((element, index): boolean => {
      const { id, children } = items[index]!;
      const { tag, atomic } = session.elements[id]!;
      found.push([element, id]);
      return (
        element.localName === tag &&
        (atomic || pair([...element.childNodes], children, found))
      );
    });
  }

  /** The text of a list item, without its checkbox and its nested blocks. */
  function inlineNodes(item: HTMLElement): Node[] {
    const nodes = [...item.childNodes];
    const isSkipped = (node: Node | undefined) =>
      (node instanceof Text && node.data.trim() === "") ||
      node instanceof HTMLInputElement;
    const end = nodes.findIndex(
      (node) => node instanceof Element && node.matches(BLOCKS),
    );
    if (end !== -1) nodes.length = end;
    while (isSkipped(nodes[0])) nodes.shift();
    while (isSkipped(nodes.at(-1))) nodes.pop();
    return nodes;
  }

  function wrapListItem(item: HTMLElement, nodes: Node[]): HTMLElement {
    const el = document.createElement("span");
    el.className = "edit-post-item";
    item.insertBefore(el, nodes[0] ?? null);
    el.append(...nodes);
    return el;
  }

  function bindBlock(block: PageBlock, candidate: HTMLElement): boolean {
    let el = candidate;
    if (block.kind === "code") {
      el = candidate.querySelector("code") ?? candidate;
      const text = el.textContent.replace(/\n$/, "");
      if (text !== block.tree[0]) return false;
      highlighted.set(
        String(block.id),
        [...el.childNodes].map((node) => node.cloneNode(true)),
      );
    } else {
      const isItem = candidate.localName === "li";
      const nodes = isItem ? inlineNodes(candidate) : [...el.childNodes];
      const found: [HTMLElement, number][] = [];
      if (!pair(nodes, block.tree, found)) return false;
      for (const [element, id] of found) {
        element.dataset.editId = String(id);
        if (session.elements[id]!.atomic) element.contentEditable = "false";
        inlineElements.set(id, element.cloneNode(true) as HTMLElement);
      }
      if (isItem) el = wrapListItem(candidate, nodes);
    }
    const item: Editable = {
      key: String(block.id),
      kind: block.kind,
      splitsInto: block.splitsInto,
      sources: [block.id],
      el,
      outer: candidate,
      original: null,
    };
    item.original = read(item);
    register(item);
    return true;
  }

  /** Returns the number of blocks that are not on the page as expected. */
  function bindBlocks(): number {
    const candidates = [...article.querySelectorAll<HTMLElement>(CANDIDATES)];
    let from = 0;
    let missed = 0;
    for (const block of session.blocks) {
      const index = candidates.findIndex(
        (candidate, position) =>
          position >= from &&
          candidate.localName === block.tag &&
          bindBlock(block, candidate),
      );
      if (index === -1) missed += 1;
      else from = index + 1;
    }
    return missed;
  }

  function bindField(key: FieldKey, el: HTMLElement) {
    const original: Tree = [session.fields[key]!].filter(Boolean);
    const item: Editable = {
      key,
      kind: "text",
      splitsInto: null,
      sources: [],
      el,
      outer: el,
      original,
    };
    el.replaceChildren(...build(original));
    register(item);
  }

  function bindFields() {
    const heading = article.querySelector<HTMLElement>(".title h1");
    if (heading && session.fields.title) bindField("title", heading);
    const list = document.createElement("div");
    list.className = "edit-post-fields not-prose";
    for (const [key, label] of Object.entries(FIELD_LABELS)) {
      if (session.fields[key as FieldKey] === undefined) continue;
      const name = document.createElement("div");
      name.textContent = label;
      const value = document.createElement("div");
      value.dataset.placeholder = "None";
      value.ariaLabel = label;
      list.append(name, value);
      bindField(key as FieldKey, value);
    }
    article.querySelector(".title")?.after(list);
    // The same text again, with a fixed prefix.
    for (const line of article.querySelectorAll<HTMLElement>("p.not-prose")) {
      if (line.textContent.trim().startsWith("Assumed audience:")) {
        line.hidden = true;
      }
    }
  }

  // --- Caret -----------------------------------------------------------------

  const selectionRange = () => {
    const selection = getSelection();
    return selection?.rangeCount ? selection.getRangeAt(0) : null;
  };

  function editableAt(node: Node | null | undefined): Editable | null {
    const element = node instanceof Element ? node : node?.parentElement;
    const el = element?.closest<HTMLElement>("[data-edit-key]");
    return (el && editables.get(el.dataset.editKey!)) ?? null;
  }

  /** The part of a block before or after the caret. */
  function besideCaret(el: HTMLElement, side: "before" | "after") {
    const caret = selectionRange()!;
    const range = document.createRange();
    range.selectNodeContents(el);
    if (side === "before")
      range.setEnd(caret.startContainer, caret.startOffset);
    else range.setStart(caret.endContainer, caret.endOffset);
    return range;
  }

  function readCaret(): Snapshot["caret"] {
    const item = editableAt(selectionRange()?.startContainer);
    return (
      item && {
        key: item.key,
        offset: besideCaret(item.el, "before").toString().length,
      }
    );
  }

  function placeCaret(el: HTMLElement, offset: number) {
    el.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let left = offset;
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      if (left <= text.length) {
        range.setStart(text, left);
        range.collapse(true);
        break;
      }
      left -= text.length;
    }
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    el.scrollIntoView({ block: "nearest" });
  }

  // --- Changing blocks -------------------------------------------------------

  function insertText(item: Editable, text: string) {
    const range = selectionRange()!;
    range.deleteContents();
    const isLastLine =
      item.kind === "code" &&
      text.endsWith("\n") &&
      besideCaret(item.el, "after").toString() === "";
    // The last line break of code is not visible, so it needs a second one.
    const node = new Text(isLastLine ? `${text}\n` : text);
    range.insertNode(node);
    range.setStart(node, text.length);
    range.collapse(true);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
  }

  function removeEmptyElements(el: HTMLElement) {
    for (const child of el.querySelectorAll<HTMLElement>("[data-edit-id]")) {
      const { atomic } = session.elements[Number(child.dataset.editId)]!;
      if (!atomic && child.textContent === "" && !child.childElementCount) {
        child.remove();
      }
    }
  }

  function createBlock(
    key: string,
    sources: number[],
    splitsInto: PageBlock["splitsInto"],
  ): Editable {
    const outer = document.createElement(splitsInto ?? "p");
    const el = splitsInto === "li" ? wrapListItem(outer, []) : outer;
    const item: Editable = {
      key,
      kind: "text",
      splitsInto,
      sources,
      el,
      outer,
      original: null,
    };
    register(item);
    return item;
  }

  function split(item: Editable): Editable {
    selectionRange()!.deleteContents();
    const tail = besideCaret(item.el, "after").extractContents();
    newBlocks += 1;
    const next = createBlock(
      `n${newBlocks}`,
      [...item.sources],
      item.splitsInto,
    );
    next.el.append(tail);
    removeEmptyElements(item.el);
    removeEmptyElements(next.el);
    item.outer.after(next.outer);
    placeCaret(next.el, 0);
    return next;
  }

  const canMerge = (first: Editable, second: Editable) =>
    first.splitsInto !== null &&
    first.splitsInto === second.splitsInto &&
    first.outer.nextElementSibling === second.outer;

  function merge(first: Editable, second: Editable) {
    const offset = first.el.textContent.length;
    first.el.append(...second.el.childNodes);
    first.sources = [...new Set([...first.sources, ...second.sources])];
    second.outer.remove();
    placeCaret(first.el, offset);
  }

  // --- History ---------------------------------------------------------------

  const history: Snapshot[] = [];
  let position = -1;

  function record(isTyping: boolean) {
    const blocks = current().map((item) => ({
      key: item.key,
      sources: [...item.sources],
      tree: read(item),
    }));
    const caret = readCaret();
    const last = history[position];
    if (last && JSON.stringify(last.blocks) === JSON.stringify(blocks)) return;
    const snapshot = { blocks, caret, isTyping, time: Date.now() };
    const continues =
      isTyping &&
      last?.isTyping &&
      last.caret?.key === caret?.key &&
      snapshot.time - last.time < 1000;
    if (!continues) position += 1;
    history.length = position;
    history.push(snapshot);
  }

  function show(blocks: Snapshot["blocks"]) {
    let previous: Editable | undefined;
    for (const { key, sources, tree } of blocks) {
      const item =
        editables.get(key) ??
        createBlock(
          key,
          sources,
          editables.get(String(sources[0]))?.splitsInto ?? null,
        );
      item.sources = [...sources];
      if (!item.outer.isConnected) previous?.outer.after(item.outer);
      if (!sameTree(read(item), tree)) fill(item, tree);
      previous = item;
    }
    const keys = new Set(blocks.map(({ key }) => key));
    for (const item of current()) {
      if (!keys.has(item.key)) item.outer.remove();
    }
  }

  function travel(step: 1 | -1) {
    const target = history[position + step];
    if (!target) return;
    // The caret goes to the change: after it for redo, where it was for undo.
    const caret = target.caret ?? history[position]!.caret;
    position += step;
    show(target.blocks);
    const item = editables.get(caret?.key ?? "");
    if (caret && item?.outer.isConnected) placeCaret(item.el, caret.offset);
    update();
  }

  function restore(state: BlockState[]) {
    for (const { key } of state) {
      if (key.startsWith("n")) {
        newBlocks = Math.max(newBlocks, Number(key.slice(1)));
      }
    }
    show(
      state
        .filter(({ key, isGone }) => {
          return !isGone && (key.startsWith("n") || editables.has(key));
        })
        .map(({ key, sources, tree }) => ({
          key,
          sources,
          tree: tree ?? editables.get(key)?.original ?? [],
        })),
    );
  }

  // --- Saving ----------------------------------------------------------------

  const bar = document.createElement("div");
  bar.className = "edit-post-bar";
  bar.role = "region";
  bar.ariaLabel = "Post editor";
  const status = document.createElement("p");
  status.role = "status";
  const button = (label: string, action: () => void) => {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    // Keeps the caret in the text.
    element.addEventListener("pointerdown", (event) => event.preventDefault());
    element.addEventListener("click", action);
    return element;
  };
  const undo = button("Undo", () => travel(-1));
  const redo = button("Redo", () => travel(1));
  const send = button("Send to agent", () => void finish());
  send.className = "is-primary";
  bar.append(status, undo, redo, send);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let isUnsaved = false;
  let saving: Promise<boolean> = Promise.resolve(true);

  const request = (done: boolean): RequestInit => {
    const body: DraftRequest = { base: session.base, state: toState(), done };
    return {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
  };

  function setStatus(text: string, isError = false) {
    status.textContent = text;
    status.classList.toggle("is-error", isError);
  }

  /** One request at a time, so an older draft cannot replace a newer one. */
  function save(done = false): Promise<boolean> {
    clearTimeout(timer);
    saving = saving.then(async () => {
      isUnsaved = false;
      try {
        const response = await fetch(`${API}/draft`, request(done));
        if (!response.ok) throw new Error(String(response.status));
        const { changes } = (await response.json()) as { changes: number };
        if (!isUnsaved) {
          const noun = changes === 1 ? "change" : "changes";
          setStatus(changes ? `${changes} ${noun} saved` : "No changes");
        }
        return true;
      } catch {
        isUnsaved = true;
        setStatus("Not saved. The editing session may have ended.", true);
        return false;
      }
    });
    return saving;
  }

  async function finish() {
    send.disabled = true;
    for (const { el } of current()) el.contentEditable = "false";
    if (await save(true)) {
      setStatus("Sent to the agent. You can close this page.");
      undo.remove();
      redo.remove();
      send.remove();
      article.classList.remove("edit-post");
    } else {
      send.disabled = false;
      for (const item of current()) register(item);
    }
  }

  function mark() {
    for (const item of current()) {
      const isEmpty =
        item.el.textContent.trim() === "" &&
        !item.el.querySelector("[contenteditable=false]");
      item.el.classList.toggle("is-edited", isChanged(item));
      item.el.classList.toggle("is-empty", isEmpty);
    }
    undo.disabled = position <= 0;
    redo.disabled = position >= history.length - 1;
  }

  function update() {
    mark();
    isUnsaved = true;
    setStatus("Saving…");
    clearTimeout(timer);
    timer = setTimeout(() => void save(), 400);
  }

  // --- Input -----------------------------------------------------------------

  function afterEdit(isTyping = false) {
    record(isTyping);
    update();
  }

  /** Deletes the break between two blocks when the caret is next to it. */
  function mergeAtEdge(item: Editable, isBackward: boolean): boolean {
    const side = isBackward ? "before" : "after";
    if (
      !selectionRange()?.collapsed ||
      besideCaret(item.el, side).toString() !== ""
    ) {
      return false;
    }
    const blocks = current();
    const index = blocks.indexOf(item);
    const [first, second] = isBackward
      ? [blocks[index - 1], item]
      : [item, blocks[index + 1]];
    if (!first || !second || !canMerge(first, second)) return false;
    merge(first, second);
    afterEdit();
    return true;
  }

  article.addEventListener("beforeinput", (event) => {
    const item = editableAt(event.target as Node);
    if (!item) return;
    const { inputType } = event;
    if (inputType === "historyUndo" || inputType === "historyRedo") {
      event.preventDefault();
      travel(inputType === "historyUndo" ? -1 : 1);
    } else if (
      inputType === "insertParagraph" ||
      inputType === "insertLineBreak"
    ) {
      event.preventDefault();
      if (item.kind === "code") insertText(item, "\n");
      else if (item.splitsInto) split(item);
      else return setStatus("Enter cannot add a paragraph here.");
      afterEdit();
    } else if (
      inputType.startsWith("format") ||
      inputType === "insertFromDrop" ||
      inputType === "insertLink"
    ) {
      event.preventDefault();
    } else if (inputType.startsWith("delete")) {
      if (mergeAtEdge(item, !inputType.endsWith("Forward"))) {
        event.preventDefault();
      }
    }
  });

  article.addEventListener("input", () => afterEdit(true));

  article.addEventListener("paste", (event) => {
    let item = editableAt(event.target as Node);
    if (!item) return;
    event.preventDefault();
    const text = (event.clipboardData?.getData("text/plain") ?? "").replace(
      /\r\n?/g,
      "\n",
    );
    if (!text) return;
    if (item.kind === "code") {
      insertText(item, text);
    } else {
      const parts = item.splitsInto
        ? text.replace(/^\n+|\n+$/g, "").split(/\n\s*\n/)
        : [text];
      for (const [index, part] of parts.entries()) {
        if (index > 0) item = split(item);
        insertText(item, part.replace(/\s*\n\s*/g, " "));
      }
    }
    afterEdit();
  });

  /** Moves the caret to the next block from the last line, and back. */
  function crossBlock(event: KeyboardEvent, item: Editable) {
    const range = selectionRange();
    if (!range?.collapsed) return;
    const isDown = event.key === "ArrowDown";
    const box = item.el.getBoundingClientRect();
    const caret = range.getClientRects()[0] ?? box;
    const line = parseFloat(getComputedStyle(item.el).lineHeight) || 24;
    const distance = isDown ? box.bottom - caret.bottom : caret.top - box.top;
    if (caret !== box && distance > line * 0.8) return;
    const blocks = current();
    const next = blocks[blocks.indexOf(item) + (isDown ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.el.scrollIntoView({ block: "nearest" });
    const target = next.el.getBoundingClientRect();
    const x = Math.min(Math.max(caret.left, target.left + 1), target.right - 1);
    const y = isDown ? target.top + line / 2 : target.bottom - line / 2;
    const point = document.caretPositionFromPoint?.(x, y);
    const isInside = point && next.el.contains(point.offsetNode);
    placeCaret(next.el, isDown ? 0 : next.el.textContent.length);
    if (isInside) getSelection()?.collapse(point.offsetNode, point.offset);
  }

  article.addEventListener("keydown", (event) => {
    const item = editableAt(event.target as Node);
    if (!item || event.isComposing) return;
    const isCommand = event.metaKey || event.ctrlKey;
    if (isCommand && event.key.toLowerCase() === "z") {
      event.preventDefault();
      travel(event.shiftKey ? 1 : -1);
    } else if (event.key === "Backspace" || event.key === "Delete") {
      // WebKit sends no beforeinput when the block has nothing to delete.
      if (mergeAtEdge(item, event.key === "Backspace")) event.preventDefault();
    } else if (event.key === "Escape") {
      item.el.blur();
    } else if (
      (event.key === "ArrowDown" || event.key === "ArrowUp") &&
      !isCommand &&
      !event.shiftKey &&
      !event.altKey
    ) {
      crossBlock(event, item);
    }
  });

  addEventListener("pagehide", () => {
    if (!isUnsaved) return;
    void fetch(`${API}/draft`, { ...request(false), keepalive: true });
  });

  // --- Start -----------------------------------------------------------------

  const missed = bindBlocks();
  bindFields();
  article.classList.add("edit-post");
  document.body.append(bar);
  setStatus(
    missed
      ? `Click any text to edit it. ${missed} blocks cannot be edited here.`
      : "Click any text to edit it",
  );
  if (session.state) {
    restore(session.state);
    void save();
  }
  record(false);
  mark();
}

const response = await fetch(`${API}/session`);
const session = (await response.json()) as SessionData;
const article = document.querySelector<HTMLElement>("main article");
if (article && samePath(session.page, location.pathname)) {
  startEditor(session, article);
}
