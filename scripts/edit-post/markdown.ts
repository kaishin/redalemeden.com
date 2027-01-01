/**
 * Maps the rendered text of a post to its Markdown source, and writes text
 * edits back. Only the characters that changed are replaced: everything else,
 * including line wrapping, escapes and emphasis style, stays byte-identical.
 */
import { markdownToHast, type HastNode } from "satteri";

/** Text, and inline elements by id. Atomic elements have no children. */
export type Tree = (string | { id: number; children: Tree })[];

export const FIELD_KEYS = ["title", "description", "audience"] as const;
export type FieldKey = (typeof FIELD_KEYS)[number];

/**
 * A block as the page shows it now, in document order. A block of the source
 * that is not listed is unchanged.
 */
export interface BlockState {
  /** A block id ("12"), a front matter field ("title"), or a new block ("n1"). */
  key: string;
  /** The blocks its text came from. Several after a merge. */
  sources: number[];
  /** Absent when the block is unchanged. */
  tree?: Tree;
  /** The block was merged into another one. */
  isGone?: boolean;
}

/** What the page needs to find a block and make it editable. */
export interface PageBlock {
  id: number;
  tag: string;
  kind: "text" | "code";
  tree: Tree;
  /** What Enter creates, if the block can be split. */
  splitsInto: "p" | "li" | null;
}

export interface PageElement {
  tag: string;
  atomic: boolean;
}

/** One rendered character and the source it came from. */
interface Atom {
  text: string;
  raw: string;
}

interface InlineElement {
  id: number;
  tag: string;
  atomic: boolean;
  open: string;
  close: string;
  items: Item[];
}

type Item = Atom | InlineElement;

interface Block extends PageBlock {
  /** Source range of the text, without its markers. */
  start: number;
  end: number;
  items: Item[];
  /** Goes between this block and one split off it. */
  separator: string;
  /** Source range to delete with the block, if it can be deleted. */
  removal: [number, number] | null;
  /** The fences around code, and where each one starts. */
  fence: { marker: string; open: number; close: number } | null;
}

export interface Post {
  source: string;
  blocks: Block[];
  elements: Map<number, InlineElement>;
  fields: Partial<Record<FieldKey, string>>;
}

export interface EditResult {
  markdown: string;
  /** Number of blocks and fields that differ from the source. */
  changes: number;
  /** Things an agent should look at before it accepts the edit. */
  notes: string[];
}

const TEXT_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "td",
  "th",
]);
const INLINE_TAGS = new Set(["a", "em", "strong", "del", "code"]);
const BLOCK_TAGS = new Set([
  ...TEXT_TAGS,
  ..."ul ol li pre blockquote table hr section div".split(" "),
]);
const VOID_TAGS = new Set(["br", "img", "wbr"]);

const isElement = (item: Item): item is InlineElement => "items" in item;
const isBlank = (text: string) => /^\s*$/.test(text);

// --- Reading -----------------------------------------------------------------

const range = (node: HastNode): [number, number] | null => {
  const { position } = node;
  const start = position?.start.offset;
  const end = position?.end.offset;
  return start === undefined || end === undefined ? null : [start, end];
};

/** Pairs each rendered character with its source. Null if they do not line up. */
export function align(
  rendered: string,
  raw: string,
  isCode = false,
): Atom[] | null {
  const atoms: Atom[] = [];
  let at = 0;
  for (const text of rendered) {
    const rest = raw.slice(at);
    const match =
      rest === ""
        ? isBlank(text) && ""
        : (sourceOf(text, rest, isCode) ?? false);
    if (match === false) return null;
    atoms.push({ text, raw: match });
    at += match.length;
  }
  const last = atoms.at(-1);
  if (!last || !isBlank(raw.slice(at))) return null;
  last.raw += raw.slice(at);
  return atoms;
}

const SMART: Record<string, RegExp> = {
  "“": /^"/,
  "”": /^"/,
  "‘": /^'/,
  "’": /^'/,
  "…": /^\.\.\./,
  "—": /^---/,
  "–": /^--/,
};

function sourceOf(text: string, rest: string, isCode: boolean): string | null {
  // A line break in the source, with the markers of the next line.
  if (text === "\n" || (isCode && text === " ")) {
    const lineBreak = /^[ \t]*\r?\n[ \t>]*/.exec(rest);
    if (lineBreak) return lineBreak[0];
  }
  if (isCode) {
    if (text === "|" && rest.startsWith("\\|")) return "\\|";
  } else {
    if (rest.startsWith(`\\${text}`) && /[!-/:-@[-`{-~]/.test(text)) {
      return rest.slice(0, 2);
    }
    const entity = /^&(?:#\d+|#x[\da-f]+|[a-z][\da-z]*);/i.exec(rest)?.[0];
    if (entity && (text !== "&" || /^&(?:amp|#38|#x26);$/i.test(entity))) {
      return entity;
    }
    const smart = SMART[text]?.exec(rest)?.[0];
    if (smart) return smart;
  }
  return rest.startsWith(text) ? text : null;
}

class Reader {
  readonly blocks: Block[] = [];
  readonly elements = new Map<number, InlineElement>();
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  visit(node: HastNode, parentTag = ""): void {
    if (node.type !== "element" && node.type !== "root") return;
    const tag = node.type === "element" ? node.tagName : "";
    const children = node.children as HastNode[];
    if (tag === "pre") {
      this.addCode(node);
    } else if (TEXT_TAGS.has(tag)) {
      this.addText(node, tag, children, parentTag);
    } else {
      if (tag === "li") {
        const end = children.findIndex(
          (child) => child.type === "element" && BLOCK_TAGS.has(child.tagName),
        );
        const inline = end === -1 ? children : children.slice(0, end);
        this.addText(node, tag, inline, parentTag, end === -1);
      }
      for (const child of children) this.visit(child, tag);
    }
  }

  private addText(
    node: HastNode,
    tag: string,
    children: HastNode[],
    parentTag: string,
    isWhole = true,
  ): void {
    // Generated nodes around the text, such as a checkbox or a footnote's
    // back link, have no position.
    const first = children.findIndex((child) => range(child));
    const last = children.findLastIndex((child) => range(child));
    const nodeRange = range(node);
    if (first === -1 || !nodeRange) return;
    const start = range(children[first]!)![0];
    const end = range(children[last]!)![1];
    const trailing = children
      .slice(last + 1)
      .filter((child) => child.type === "element");
    const items = this.readItems(
      [...children.slice(first, last + 1), ...trailing],
      start,
      end,
    );
    if (!items || !items.some((item) => !isElement(item) || !item.atomic)) {
      return;
    }

    const lineStart = this.source.lastIndexOf("\n", start - 1) + 1;
    const prefix = this.source.slice(lineStart, start);
    const block: Block = {
      id: this.blocks.length,
      tag,
      kind: "text",
      tree: toTree(items),
      start,
      end,
      items,
      splitsInto: null,
      separator: "",
      removal: null,
      fence: null,
    };
    const isPlain =
      isWhole &&
      nodeRange[1] === end &&
      /^[ \t]*(\r?\n|$)/.test(this.source.slice(end));
    if (isPlain && parentTag === "" && /^(#{1,6}[ \t]+)?$/.test(prefix)) {
      block.splitsInto = "p";
      block.separator = "\n\n";
      block.removal = this.paragraphRemoval(lineStart, end);
    }
    const marker =
      /^([\s>]*)([-*+]|(\d+)([.)]))([ \t]+)(\[[ xX]\][ \t]+)?$/.exec(prefix);
    if (isPlain && tag === "li" && marker) {
      const [, indent, bullet, number, delimiter, gap, checkbox] = marker;
      const next = number ? `${Number(number) + 1}${delimiter}` : bullet;
      block.splitsInto = "li";
      block.separator = `\n${indent}${next}${gap}${checkbox ? "[ ] " : ""}`;
      block.removal = [lineStart, Math.min(end + 1, this.source.length)];
    }
    this.blocks.push(block);
  }

  /** The paragraph and the blank lines after it, or before it at the end. */
  private paragraphRemoval(start: number, end: number): [number, number] {
    const after = /^\s*\n(?=\S|[ \t]+\S)/.exec(this.source.slice(end));
    if (after) return [start, end + after[0].length];
    const before = /\n\s*$/.exec(this.source.slice(0, start));
    return [before ? before.index : start, this.source.trimEnd().length];
  }

  /** Fenced code. The text is the lines between the fences. */
  private addCode(node: HastNode): void {
    const nodeRange = range(node);
    if (!nodeRange) return;
    const raw = this.source.slice(...nodeRange);
    const fence = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1[`~]*$/.exec(raw);
    const code = (node as { children: HastNode[] }).children[0];
    const text = collectText(code).replace(/\n$/, "");
    // Indented code, such as in a list, does not match its source.
    if (!fence || fence[2] !== text || text === "") return;
    const start = nodeRange[0] + raw.indexOf("\n") + 1;
    const end = start + text.length;
    this.blocks.push({
      id: this.blocks.length,
      tag: "pre",
      kind: "code",
      tree: [text],
      start,
      end,
      items: [],
      splitsInto: null,
      separator: "",
      removal: null,
      fence: { marker: fence[1]!, open: nodeRange[0], close: end + 1 },
    });
  }

  /** Null when the source of some text is not certain. */
  private readItems(
    nodes: HastNode[],
    start: number,
    end: number,
    isCode = false,
  ): Item[] | null {
    type Frame = { tag: string; open: string; items: Item[] };
    const frames: Frame[] = [{ tag: "", open: "", items: [] }];
    let at = start;
    for (const [index, node] of nodes.entries()) {
      const items = frames.at(-1)!.items;
      const next = nodes.slice(index).map(range).find(Boolean)?.[0] ?? end;
      const position = range(node);
      if (position && position[0] !== at) {
        // The indent of a wrapped line belongs to the line break before it.
        const gap = this.source.slice(at, position[0]);
        const previous = items.at(-1);
        if (!previous || position[0] < at || !/^[ \t>]*$/.test(gap)) {
          return null;
        }
        if (!isElement(previous)) previous.raw += gap;
        else if (previous.atomic) previous.open += gap;
        else return null;
      }
      if (position) at = position[1];

      if (node.type === "text") {
        const raw = position
          ? this.source.slice(...position)
          : this.source.slice(at, next);
        if (!position) at = next;
        const atoms = raw
          ? align(node.value, raw, isCode)
          : Array.from(node.value, (text) => ({ text, raw: "" }));
        if (!atoms) return null;
        items.push(...atoms);
      } else if (node.type === "raw") {
        const tag = /^<(\/?)([a-z][a-z\d]*)\b[^>]*?>$/i.exec(node.value);
        if (!tag || !position) return null;
        const [, slash, name] = tag;
        // Not `node.value`, which leaves out the markers of wrapped lines.
        const raw = this.source.slice(...position);
        if (VOID_TAGS.has(name!)) {
          items.push(this.element(name!, raw, "", [], true));
        } else if (!slash) {
          frames.push({ tag: name!, open: raw, items: [] });
        } else {
          const frame = frames.pop()!;
          if (frame.tag !== name || frames.length === 0) return null;
          frames
            .at(-1)!
            .items.push(this.element(name, frame.open, raw, frame.items));
        }
      } else if (node.type === "element") {
        const element = this.readElement(node, position);
        if (!element) return null;
        items.push(element);
      } else {
        return null;
      }
    }
    return frames.length === 1 && at === end ? frames[0]!.items : null;
  }

  private readElement(
    node: Extract<HastNode, { type: "element" }>,
    position: [number, number] | null,
  ): InlineElement | null {
    const tag = node.tagName;
    const raw = position ? this.source.slice(...position) : "";
    const children = node.children as HastNode[];
    if (tag === "code") {
      const match = /^(`+)([\s\S]*?)\1$/.exec(raw);
      if (!match) return null;
      const text = collectText(node);
      const pad = /^\s[\s\S]*\s$/.test(match[2]!) && !/^\s/.test(text) ? 1 : 0;
      const content = match[2]!.slice(pad, match[2]!.length - pad);
      const items = align(text, content, true);
      const open = match[1] + " ".repeat(pad);
      const close = " ".repeat(pad) + match[1];
      return items && this.element(tag, open, close, items);
    }
    const ranges = children.map(range).filter((item) => item !== null);
    if (!position || !INLINE_TAGS.has(tag) || ranges.length === 0) {
      return this.element(tag, raw, "", [], true);
    }
    const start = ranges[0]![0];
    const end = ranges.at(-1)![1];
    const items = this.readItems(children, start, end);
    return (
      items &&
      this.element(
        tag,
        this.source.slice(position[0], start),
        this.source.slice(end, position[1]),
        items,
      )
    );
  }

  private element(
    tag: string,
    open: string,
    close: string,
    items: Item[],
    atomic = false,
  ): InlineElement {
    const id = this.elements.size;
    const element = { id, tag, atomic, open, close, items };
    this.elements.set(id, element);
    return element;
  }
}

function collectText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value;
  return "children" in node
    ? (node.children as HastNode[]).map(collectText).join("")
    : "";
}

function toTree(items: Item[]): Tree {
  const tree: Tree = [];
  for (const item of items) {
    if (isElement(item)) {
      tree.push({ id: item.id, children: toTree(item.items) });
    } else if (typeof tree.at(-1) === "string") {
      tree[tree.length - 1] += item.text;
    } else {
      tree.push(item.text);
    }
  }
  return tree;
}

export function parsePost(source: string): Post {
  // The features that Astro turns on by default.
  const hast = markdownToHast(source, {
    features: { gfm: true, frontmatter: true, smartPunctuation: true },
  });
  const reader = new Reader(source);
  reader.visit(hast);
  return {
    source,
    blocks: reader.blocks,
    elements: reader.elements,
    fields: readFields(source),
  };
}

// --- Front matter ------------------------------------------------------------

const frontmatterEnd = (source: string) =>
  /^---\r?\n[\s\S]*?\n(?=---\r?\n)/.exec(source)?.[0].length ?? 0;

function fieldMatch(source: string, key: FieldKey): RegExpExecArray | null {
  const head = source.slice(0, frontmatterEnd(source));
  return new RegExp(`^${key}:(.*(?:\\n[ \\t]+.*)*)\\n`, "m").exec(head);
}

function readFields(source: string): Post["fields"] {
  const fields: Post["fields"] = {};
  for (const key of FIELD_KEYS) {
    const match = fieldMatch(source, key);
    const value = match ? parseScalar(match[1]!) : "";
    if (value !== null && frontmatterEnd(source) > 0) fields[key] = value;
  }
  return fields;
}

/** Null for YAML that this does not read, such as block scalars. */
function parseScalar(yaml: string): string | null {
  const value = yaml.trim().replace(/\s*\n\s*/g, " ");
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return null;
    }
  }
  if (value.startsWith("'")) {
    return /^'(?:[^']|'')*'$/.test(value)
      ? value.slice(1, -1).replaceAll("''", "'")
      : null;
  }
  return /^[|>&*!{[#]|\s#/.test(value) ? null : value;
}

function writeField(source: string, key: FieldKey, value: string): string {
  const line = value ? `${key}: ${JSON.stringify(value)}\n` : "";
  const match = fieldMatch(source, key);
  const anchor = match ?? fieldMatch(source, "title");
  if (!anchor) return source;
  const start = match ? match.index : anchor.index + anchor[0].length;
  const end = anchor.index + anchor[0].length;
  return source.slice(0, start) + line + source.slice(end);
}

// --- Writing -----------------------------------------------------------------

/** What a browser or a phone keyboard inserts, as plain source characters. */
const plain = (text: string) =>
  text
    .replace(/[\u200b\ufeff]/g, "")
    .replace(/[\s\u00a0]/g, " ")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');

const sameCharacter = (a: string, b: string) =>
  a === b || (isBlank(a) && isBlank(b));

/** The source for `text`: kept characters keep the source they had. */
function mergeText(atoms: Atom[], text: string, isCode: boolean): string {
  const next = Array.from(text);
  let start = 0;
  while (
    start < Math.min(atoms.length, next.length) &&
    sameCharacter(atoms[start]!.text, next[start]!)
  ) {
    start += 1;
  }
  let end = 0;
  while (
    end < Math.min(atoms.length, next.length) - start &&
    sameCharacter(atoms.at(-1 - end)!.text, next.at(-1 - end)!)
  ) {
    end += 1;
  }
  const raw = (items: Atom[]) => items.map((atom) => atom.raw).join("");
  const merged =
    raw(atoms.slice(0, start)) +
    mergeMiddle(
      atoms.slice(start, atoms.length - end),
      next.slice(start, next.length - end),
    ) +
    raw(atoms.slice(atoms.length - end));
  // Deleting a word leaves the spaces around it.
  return isCode ? merged : merged.replace(/(\S) {2,}(?=\S)/g, "$1 ");
}

const MAX_CELLS = 4_000_000;

/** Longest common subsequence, so text between two edits keeps its source. */
function mergeMiddle(atoms: Atom[], next: string[]): string {
  const width = next.length + 1;
  if (atoms.length * next.length > MAX_CELLS || atoms.length === 0) {
    return plain(next.join(""));
  }
  const lengths = new Uint16Array((atoms.length + 1) * width);
  for (let a = atoms.length - 1; a >= 0; a -= 1) {
    for (let b = next.length - 1; b >= 0; b -= 1) {
      lengths[a * width + b] = sameCharacter(atoms[a]!.text, next[b]!)
        ? lengths[(a + 1) * width + b + 1]! + 1
        : Math.max(lengths[(a + 1) * width + b]!, lengths[a * width + b + 1]!);
    }
  }
  let result = "";
  let a = 0;
  for (let b = 0; b < next.length;) {
    if (a < atoms.length && sameCharacter(atoms[a]!.text, next[b]!)) {
      result += atoms[a]!.raw;
      a += 1;
      b += 1;
    } else if (
      a < atoms.length &&
      lengths[(a + 1) * width + b]! >= lengths[a * width + b + 1]!
    ) {
      a += 1;
    } else {
      result += plain(next[b]!);
      b += 1;
    }
  }
  return result;
}

function treeText(tree: Tree): string {
  return tree
    .map((node) => (typeof node === "string" ? node : treeText(node.children)))
    .join("");
}

function writeTree(
  post: Post,
  tree: Tree,
  items: Item[],
  isCode = false,
): string {
  const indexOf = (node: Tree[number] | undefined) =>
    typeof node === "object"
      ? items.findIndex((item) => isElement(item) && item.id === node.id)
      : -1;
  return tree
    .map((node, index) => {
      if (typeof node === "string") {
        // Only the text between the same two elements is a candidate.
        const from = indexOf(tree[index - 1]) + 1;
        const to = indexOf(tree[index + 1]);
        const atoms = items
          .slice(from, to === -1 ? undefined : to)
          .filter((item): item is Atom => !isElement(item));
        return mergeText(atoms, node, isCode);
      }
      const element = post.elements.get(node.id);
      if (!element) throw new Error(`Unknown element ${node.id}`);
      if (element.atomic) return element.open;
      const inner = writeTree(
        post,
        node.children,
        element.items,
        element.tag === "code",
      );
      if (isBlank(inner)) return inner;
      if (element.tag === "code" && element.open.startsWith("`")) {
        return writeCode(element, inner);
      }
      return element.open + inner + element.close;
    })
    .reduce((text, part, index, parts) => {
      // A deleted element leaves the spaces around it.
      const isGap = index > 1 && isBlank(parts[index - 1]!);
      return text + (isGap && / $/.test(text) ? part.trimStart() : part);
    }, "");
}

/** A code span needs a longer fence than any backticks inside it. */
function writeCode(element: InlineElement, inner: string): string {
  const runs = inner.match(/`+/g)?.map((run) => run.length) ?? [];
  const fence = element.open.trim().length;
  if (!runs.includes(fence)) return element.open + inner + element.close;
  const longer = "`".repeat(Math.max(...runs) + 1);
  return `${longer} ${inner} ${longer}`;
}

/** What a code fence needs so that no line of the code closes it. */
function fenceExtension(marker: string, code: string): string {
  const closing = new RegExp(`^ {0,3}(${marker}+)[ \\t\\r]*$`, "gm");
  const runs = [...code.matchAll(closing)].map((match) => match[1]!.length);
  const missing = Math.max(0, ...runs.map((run) => run + 1 - marker.length));
  return marker[0]!.repeat(missing);
}

function hasContent(post: Post, tree: Tree): boolean {
  return tree.some((node) =>
    typeof node === "string"
      ? !isBlank(node.replace(/[\u200b\ufeff]/g, ""))
      : post.elements.get(node.id)?.atomic || hasContent(post, node.children),
  );
}

export function applyEdits(post: Post, state: BlockState[]): EditResult {
  const { source, blocks } = post;
  const notes: string[] = [];
  const replacements: { start: number; end: number; text: string }[] = [];
  const fields: [FieldKey, string][] = [];
  const texts: string[] = [];
  let changes = 0;

  // New blocks belong to the last source block before them.
  const added = new Map<number, BlockState[]>();
  const present = new Map<number, BlockState>();
  let anchor = -1;
  for (const item of state) {
    const field = FIELD_KEYS.find((key) => key === item.key);
    if (field) {
      if (!item.tree) continue;
      const value = plain(treeText(item.tree)).replace(/ +/g, " ").trim();
      if (value === post.fields[field]) continue;
      if (field === "title" && !value) {
        notes.push("The title was emptied. The old title was kept.");
        continue;
      }
      fields.push([field, value]);
      changes += 1;
    } else if (/^\d+$/.test(item.key) && blocks[Number(item.key)]) {
      present.set(Number(item.key), item);
      if (!item.isGone) anchor = Number(item.key);
    } else if (/^n\d+$/.test(item.key) && anchor !== -1) {
      added.set(anchor, [...(added.get(anchor) ?? []), item]);
    } else {
      throw new Error(`Unknown block ${item.key}`);
    }
  }

  for (const block of blocks) {
    const item: BlockState = present.get(block.id) ?? {
      key: String(block.id),
      sources: [block.id],
    };
    const extra = added.get(block.id) ?? [];
    const original = source.slice(block.start, block.end);
    const written: string[] = [];
    for (const entry of item.isGone ? extra : [item, ...extra]) {
      if (!entry.tree) {
        written.push(original);
        if (block.kind === "text") texts.push(treeText(block.tree));
      } else if (block.kind === "code") {
        written.push(treeText(entry.tree).replaceAll("\u00a0", " "));
      } else if (hasContent(post, entry.tree)) {
        const items = entry.sources.flatMap((id) => blocks[id]?.items ?? []);
        written.push(writeTree(post, entry.tree, items).trim());
        texts.push(treeText(entry.tree));
      }
    }
    if (written.length === 1 && written[0] === original) continue;
    const isKept = !item.tree && !item.isGone;
    changes += Math.max(1, written.length - (isKept ? 1 : 0));
    const extension = block.fence
      ? fenceExtension(block.fence.marker, written[0] ?? "")
      : "";
    if (block.fence && extension) {
      for (const start of [block.fence.open, block.fence.close]) {
        replacements.push({ start, end: start, text: extension });
      }
    }
    if (written.length > 0) {
      const text = written.join(block.separator || "\n\n");
      replacements.push({ start: block.start, end: block.end, text });
    } else if (block.removal) {
      const [start, end] = block.removal;
      replacements.push({ start, end, text: "" });
    } else {
      replacements.push({ start: block.start, end: block.end, text: "" });
      notes.push(
        `This <${block.tag}> was emptied, but its Markdown markers are still there: ${quote(original)}`,
      );
    }
  }

  let markdown = source;
  replacements.sort((a, b) => b.start - a.start);
  for (const { start, end, text } of replacements) {
    markdown = markdown.slice(0, start) + text + markdown.slice(end);
  }
  if (replacements.length > 0) {
    const rendered = new Set(renderedTexts(markdown));
    for (const text of texts) {
      if (rendered.has(comparable(text))) continue;
      notes.push(
        `This text renders differently from what was typed, probably because it contains Markdown or HTML syntax: ${quote(text)}`,
      );
    }
  }
  for (const [key, value] of fields) {
    markdown = writeField(markdown, key, value);
  }
  return { markdown, changes, notes };
}

const quote = (text: string) =>
  JSON.stringify(text.length > 120 ? `${text.slice(0, 120)}…` : text);

/** Text without the differences that smart punctuation makes. */
const comparable = (text: string) =>
  plain(text)
    .replaceAll("…", "...")
    .replaceAll("—", "---")
    .replaceAll("–", "--")
    .replace(/ +/g, " ")
    .trim();

function renderedTexts(source: string): string[] {
  return parsePost(source)
    .blocks.filter((block) => block.kind === "text")
    .map((block) => comparable(treeText(block.tree)));
}
