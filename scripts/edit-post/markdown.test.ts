import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  applyEdits,
  parsePost,
  type BlockState,
  type Post,
  type Tree,
} from "./markdown.ts";

const FRONT = `---\ntitle: "A post"\ntags: []\n---\n\n`;

const initial = (post: Post): BlockState[] =>
  post.blocks.map(({ id }) => ({ key: String(id), sources: [id] }));

const mapText = (tree: Tree, change: (text: string) => string): Tree =>
  tree.map((node) =>
    typeof node === "string"
      ? change(node)
      : { ...node, children: mapText(node.children, change) },
  );

/** Edits one block of a post body, and returns the new body. */
function edit(body: string, id: number, change: (text: string) => string) {
  const post = parsePost(FRONT + body);
  const state = initial(post);
  state[id]!.tree = mapText(post.blocks[id]!.tree, change);
  const result = applyEdits(post, state);
  assert.ok(result.markdown.startsWith(FRONT));
  return { ...result, body: result.markdown.slice(FRONT.length) };
}

test("changes only the edited words", () => {
  const body = `I've *kept* \\*this\\* &amp; that...\nwrapped _line_ -- [old link](https://a.b "t").\n\nNext.\n`;
  assert.equal(
    edit(body, 0, (text) => text.replace("old", "new")).body,
    body.replace("old", "new"),
  );
});

test("keeps the source between two edits in one text", () => {
  const body = `one \\* two... three\nfour "five" six\n`;
  assert.equal(
    edit(body, 0, (text) => text.replace("one", "1").replace("six", "6")).body,
    `1 \\* two... three\nfour "five" 6\n`,
  );
});

test("writes typed curly quotes and no-break spaces as plain characters", () => {
  assert.equal(
    edit("Hello there.\n", 0, () => "Hello\u00a0“you”, it’s there.").body,
    `Hello "you", it's there.\n`,
  );
});

test("drops a link or emphasis when its text is deleted", () => {
  assert.equal(
    edit("See [the docs](https://a.b) today.\n", 0, (text) =>
      text === "the docs" ? "" : text,
    ).body,
    "See today.\n",
  );
});

test("keeps a code span valid when it contains backticks", () => {
  assert.equal(
    edit("Run `foo` now.\n", 0, (text) => (text === "foo" ? "a`b" : text)).body,
    "Run `` a`b `` now.\n",
  );
});

test("edits headings, quotes, tables, list items and footnotes in place", () => {
  const body = `## Old title\n\n> old quote\n> line\n\n| a | b |\n| - | - |\n| old \\| x | y |\n\n- old item\n  - nested\n- [ ] old task[^1]\n\n[^1]: old note.\n`;
  const post = parsePost(FRONT + body);
  const state = initial(post);
  for (const block of post.blocks) {
    state[block.id]!.tree = mapText(block.tree, (text) =>
      text.replace(/old/i, "new"),
    );
  }
  const { markdown, notes } = applyEdits(post, state);
  assert.equal(markdown, FRONT + body.replace(/old/gi, "new"));
  assert.deepEqual(notes, []);
});

test("keeps the indent of a wrapped line that starts with a link", () => {
  const body =
    "- See\n  [old](https://a.b) and\n  _more_.\n\n> Old\n> _quote_.\n";
  assert.equal(
    edit(body, 0, (text) => text.replace("old", "new")).body,
    body.replace("old", "new"),
  );
  assert.equal(
    edit(body, 1, (text) => text.replace("Old", "New")).body,
    body.replace("Old", "New"),
  );
});

test("keeps inline HTML", () => {
  const body = `Press <kbd>Cmd</kbd> + <kbd>I</kbd> now.\n`;
  assert.equal(
    edit(body, 0, (text) => text.replace("now", "later")).body,
    body.replace("now", "later"),
  );
});

test("edits fenced code without escaping", () => {
  const body = "```sh\nfoo --bar\nbaz\n```\n";
  assert.equal(
    edit(body, 0, (text) => text.replace("--bar", "*'x'*\n  y")).body,
    "```sh\nfoo *'x'*\n  y\nbaz\n```\n",
  );
});

test("lengthens code fences that the edited code would close", () => {
  const cases = [
    ["```", "a\n```\nb", "````"],
    ["```", "a\n`````\nb", "``````"],
    ["```", "a\n   ```  \nb", "````"],
    ["````", "a\n````\nb", "`````"],
    ["~~~", "a\n~~~\nb", "~~~~"],
    // These lines do not close the block.
    ["```", "a\n```js\nb", "```"],
    ["```", "a\n    ```\nb", "```"],
    ["```", "a\n~~~\nb", "```"],
    ["````", "a\n```\nb", "````"],
  ] as const;
  for (const [fence, code, expected] of cases) {
    const write = (marks: string, text: string) =>
      `One.\n\n${marks}sh\nls\n${marks}\n\n${marks}sh\n${text}\n${marks}\n\nEnd.\n`;
    const { body, notes } = edit(write(fence, "pwd"), 2, () => code);
    const first = `${fence}sh\nls\n${fence}`;
    const second = `${expected}sh\n${code}\n${expected}`;
    assert.equal(body, `One.\n\n${first}\n\n${second}\n\nEnd.\n`);
    assert.deepEqual(notes, []);
    assert.deepEqual(
      parsePost(FRONT + body).blocks.map(({ tree }) => tree),
      [["One."], ["ls"], [code], ["End."]],
    );
  }
});

test("splits a paragraph inside a link", () => {
  const post = parsePost(
    `${FRONT}One [two three](https://a.b) four.\n\nEnd.\n`,
  );
  const id = post.elements.keys().next().value!;
  const state = initial(post);
  state[0]!.tree = ["One ", { id, children: ["two"] }];
  state.splice(1, 0, {
    key: "n1",
    sources: [0],
    tree: [{ id, children: ["three"] }, " four."],
  });
  assert.equal(
    applyEdits(post, state).markdown,
    `${FRONT}One [two](https://a.b)\n\n[three](https://a.b) four.\n\nEnd.\n`,
  );
});

test("adds list items with the next marker", () => {
  const post = parsePost(`${FRONT}1. one\n2. two\n`);
  const state = initial(post);
  state.push({ key: "n1", sources: [1], tree: ["three"] });
  assert.equal(
    applyEdits(post, state).markdown,
    `${FRONT}1. one\n2. two\n3. three\n`,
  );
});

test("merges paragraphs", () => {
  const post = parsePost(`${FRONT}One...\n\n_Two_ \\* it's.\n\nEnd.\n`);
  const id = post.elements.keys().next().value!;
  const state = [
    {
      key: "0",
      sources: [0, 1],
      tree: ["One… ", { id, children: ["Two"] }, " * it’s."],
    },
    { key: "1", sources: [1], isGone: true },
  ];
  assert.equal(
    applyEdits(post, state).markdown,
    `${FRONT}One... _Two_ \\* it's.\n\nEnd.\n`,
  );
});

test("removes emptied paragraphs and items", () => {
  const body = "One.\n\nTwo.\n\n- a\n- b\n\nThree.\n";
  assert.equal(edit(body, 0, () => "").body, "Two.\n\n- a\n- b\n\nThree.\n");
  assert.equal(
    edit(body, 2, () => " ").body,
    "One.\n\nTwo.\n\n- b\n\nThree.\n",
  );
  assert.equal(edit(body, 4, () => "").body, "One.\n\nTwo.\n\n- a\n- b\n");
});

test("notes typed text that turns into markup", () => {
  assert.equal(edit("Plain.\n", 0, () => "A **bold** word.").notes.length, 1);
  assert.equal(edit("Plain.\n", 0, () => "It's -- fine...").notes.length, 0);
});

test("edits front matter", () => {
  const post = parsePost(
    `---\ntitle: It's "old"\naudience: 'me''s'\npubDate: 2026-12-31\n---\n\nText.\n`,
  );
  assert.deepEqual(post.fields, {
    title: `It's "old"`,
    description: "",
    audience: "me's",
  });
  const { markdown, changes } = applyEdits(post, [
    { key: "title", sources: [], tree: [`It’s: "new"`] },
    { key: "description", sources: [], tree: ["Added."] },
    { key: "audience", sources: [], tree: [""] },
    ...initial(post),
  ]);
  assert.equal(changes, 3);
  assert.equal(
    markdown,
    `---\ntitle: "It's: \\"new\\""\ndescription: "Added."\npubDate: 2026-12-31\n---\n\nText.\n`,
  );
});

test("keeps blocks that the page does not list", () => {
  const post = parsePost(`${FRONT}One.\n\nTwo.\n`);
  assert.equal(applyEdits(post, []).markdown, post.source);
});

test("does not warn about code blocks that were not edited", () => {
  const post = parsePost(`${FRONT}One.\n\n\`\`\`sh\nls -la\n\`\`\`\n`);
  const state = initial(post);
  state[0]!.tree = ["Two."];
  const { markdown, notes } = applyEdits(post, state);
  assert.equal(markdown, post.source.replace("One.", "Two."));
  assert.deepEqual(notes, []);
});

test("refuses unknown blocks", () => {
  const post = parsePost(`${FRONT}Text.\n`);
  assert.throws(() => applyEdits(post, [{ key: "9", sources: [9] }]));
});

const posts = globSync(
  `${import.meta.dirname}/../../src/content/{blog,derived-data}/**/*.md`,
);

test("every post in the repository survives editing", () => {
  assert.ok(posts.length > 0);
  for (const path of posts) {
    const source = readFileSync(path, "utf8");
    const post = parsePost(source);
    assert.ok(post.blocks.length > 0, path);

    // Trees that are sent but unchanged give the same file.
    const same = post.blocks.map(({ id, tree }) => ({
      key: String(id),
      sources: [id],
      tree,
    }));
    const untouched = applyEdits(post, same);
    assert.equal(untouched.markdown, source, path);
    assert.equal(untouched.changes, 0, path);

    // A word added to the end of a text adds only that word to the source.
    for (const block of post.blocks) {
      const last = block.tree.findLastIndex((node) => typeof node === "string");
      if (last === -1) continue;
      const state = initial(post);
      state[block.id]!.tree = block.tree.map((node, index) =>
        index === last ? `${node as string}zqx` : node,
      );
      const { markdown } = applyEdits(post, state);
      assert.equal(markdown.replace("zqx", ""), source, path);
    }
  }
});
