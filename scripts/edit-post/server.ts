/**
 * Runs the Astro dev server with the editor on top, and keeps the edits on
 * disk. The post itself is never changed here: that is up to the agent.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { join, relative } from "node:path";
import { dev, type AstroIntegration } from "astro";
import {
  applyEdits,
  parsePost,
  type BlockState,
  type EditResult,
  type PageBlock,
  type PageElement,
  type Post,
} from "./markdown.ts";

export const API = "/__edit-post";
const MAX_BODY = 5 * 1024 * 1024;

/** `GET /__edit-post/session` */
export interface SessionData {
  /** Path of the page that shows the post. */
  page: string;
  /** Identifies the source that the block ids belong to. */
  base: string;
  blocks: PageBlock[];
  elements: Record<number, PageElement>;
  fields: Post["fields"];
  /** Edits from an earlier visit. */
  state: BlockState[] | null;
}

/** `PUT /__edit-post/draft` */
export interface DraftRequest {
  base: string;
  state: BlockState[];
  done: boolean;
}

export interface Outcome extends EditResult {
  editedPath: string;
  diff: string;
  /** The post was changed by someone else since the edit started. */
  isStale: boolean;
}

interface Options {
  root: string;
  postPath: string;
  page: string;
  host: string;
  port: number;
  proxyUrl?: string;
  onDone: (outcome: Outcome) => void;
}

const hash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error("The request is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startSession(options: Options) {
  const { root, postPath, page, host, port, proxyUrl, onDone } = options;
  const cache = join(
    root,
    "node_modules/.cache/edit-post",
    page.replace(/^\/|\/$/g, "").replaceAll("/", "-"),
  );
  /** By hash. An open page can still use a version the disk no longer has. */
  const posts = new Map<string, Post>();
  let isDone = false;

  const folderOf = (base: string) => join(cache, base);
  const readPost = () => readFileSync(postPath, "utf8");

  function write(path: string, text: string) {
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
  }

  function openPost(): SessionData {
    const source = readPost();
    const base = hash(source);
    const post = posts.get(base) ?? parsePost(source);
    posts.set(base, post);
    const draft = join(folderOf(base), "draft.json");
    return {
      page,
      base,
      blocks: post.blocks.map(({ id, tag, kind, tree, splitsInto }) => ({
        id,
        tag,
        kind,
        tree,
        splitsInto,
      })),
      elements: Object.fromEntries(
        [...post.elements].map(([id, { tag, atomic }]) => [
          id,
          { tag, atomic },
        ]),
      ),
      fields: post.fields,
      state: existsSync(draft)
        ? (JSON.parse(readFileSync(draft, "utf8")) as BlockState[])
        : null,
    };
  }

  function save({ base, state }: DraftRequest): Outcome {
    const post = posts.get(base)!;
    const result = applyEdits(post, state);
    const folder = folderOf(base);
    const basePath = join(folder, "base.md");
    const editedPath = join(folder, "edited.md");
    mkdirSync(folder, { recursive: true });
    write(basePath, post.source);
    write(editedPath, result.markdown);
    write(join(folder, "draft.json"), JSON.stringify(state));
    const name = relative(root, postPath);
    const { stdout } = spawnSync(
      "diff",
      ["-u", "--label", `a/${name}`, "--label", `b/${name}`].concat(
        basePath,
        editedPath,
      ),
      { encoding: "utf8" },
    );
    const isStale = !existsSync(postPath) || hash(readPost()) !== base;
    return { ...result, editedPath, diff: stdout ?? "", isStale };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const reply = (status: number, body?: unknown) => {
      response.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      response.end(body === undefined ? "" : JSON.stringify(body));
    };
    const route = `${request.method} ${request.url?.split("?")[0]}`;
    if (route === "GET /session") return reply(200, openPost());
    if (route !== "PUT /draft") return reply(404);

    // Other websites must not write here. Vite already checks the host name.
    const { origin } = request.headers;
    if (!origin || new URL(origin).host !== request.headers.host) {
      return reply(403);
    }
    const draft = JSON.parse(await readBody(request)) as DraftRequest;
    if (!posts.has(draft.base) || !Array.isArray(draft.state)) {
      return reply(400);
    }
    if (isDone) return reply(410);
    const outcome = save(draft);
    isDone = draft.done === true;
    if (isDone) response.on("close", () => onDone(outcome));
    reply(200, { changes: outcome.changes });
  }

  const editor: AstroIntegration = {
    name: "edit-post",
    hooks: {
      "astro:config:setup": ({ injectScript }) => {
        // An editing session is not a visit.
        injectScript(
          "head-inline",
          "window.goatcounter = { no_onload: true };",
        );
        injectScript("page", `import "/scripts/edit-post/client.ts";`);
      },
      "astro:server:setup": ({ server }) => {
        server.middlewares.use(API, (request, response) => {
          handle(request, response).catch((error: unknown) => {
            console.error(error);
            if (!response.headersSent) response.writeHead(400);
            response.end();
          });
        });
      },
    },
  };

  const server = await dev({
    root,
    logLevel: "error",
    devToolbar: { enabled: false },
    integrations: [editor],
    server: {
      host,
      port,
      ...(proxyUrl ? { allowedHosts: [new URL(proxyUrl).hostname] } : {}),
    },
    // A reload while someone types would move the caret.
    vite: { server: { hmr: false, ws: false } },
  });
  const urlFor = (name: string) =>
    `http://${name}:${server.address.port}${page}`;
  const url = urlFor(host === "0.0.0.0" ? "localhost" : host);
  const { status } = await fetch(url);
  if (status !== 200) {
    await server.stop();
    throw new Error(`The page ${page} answered ${status}`);
  }

  return {
    url,
    remoteUrls:
      host === "0.0.0.0"
        ? Object.values(networkInterfaces())
            .flatMap((entries) => entries ?? [])
            .filter((entry) => entry.family === "IPv4" && !entry.internal)
            .map((entry) => urlFor(entry.address))
        : [],
    proxyUrl: proxyUrl && new URL(page, proxyUrl).href,
    folder: folderOf(hash(readPost())),
    stop: () => server.stop(),
  };
}
