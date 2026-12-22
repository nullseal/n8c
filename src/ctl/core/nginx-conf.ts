/**
 * A reader of `nginx -T` output for `discover`: the http servers with the few directives n8c's
 * config holds, the upstreams and the http-level `client_max_body_size`. `nginx -T` prints every
 * file it reads after a `# configuration file <path>:` line, the main file first. Each file is
 * parsed on its own, as nginx does, and each `include` is replaced by the files it names, so a
 * snippet counts where it is included. What cannot be read for sure is named in `problems`.
 */

export interface NginxServer {
  /** The arguments of each `listen`, joined with spaces (`443 ssl http2`). */
  listen: string[];
  serverNames: string[];
  sslCertificate: string | null;
  sslCertificateKey: string | null;
  /** The server's own `client_max_body_size`, else the first one in its locations. */
  clientMaxBodySize: string | null;
  /** Every `proxy_pass` in the server's locations, in order. */
  proxyPasses: string[];
}

export interface NginxConf {
  servers: NginxServer[];
  /** Upstream name -> the address of each of its `server` lines. */
  upstreams: Map<string, string[]>;
  /** The `client_max_body_size` of the http block. */
  httpClientMaxBodySize: string | null;
  /** What could not be read for sure, one line each; empty when all of it was read. */
  problems: string[];
}

interface Directive {
  name: string;
  args: string[];
  block: Directive[] | null;
}

type Token = { word: string } | { mark: "{" | "}" | ";" };

/** How deep includes may nest before the reader gives up; nginx itself has no limit. */
const MAX_INCLUDE_DEPTH = 16;

/**
 * The end of a `*_by_lua_block` body that starts after `{` at `start`: the index after its `}`,
 * or -1. Lua's strings, long brackets and comments are skipped, as lua-nginx-module reads them.
 */
function luaBlockEnd(text: string, start: number): number {
  const longBracket = (at: number): number | null => {
    const m = /^\[(=*)\[/.exec(text.slice(at, at + 64));
    if (!m) return null;
    const end = text.indexOf(`]${m[1]}]`, at + m[0].length);
    return end < 0 ? -1 : end + m[1].length + 2;
  };
  let depth = 1;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === "-" && text[i + 1] === "-") {
      const long = longBracket(i + 2);
      if (long === -1) return -1;
      if (long !== null) {
        i = long;
      } else {
        while (i < text.length && text[i] !== "\n") i++;
      }
    } else if (c === '"' || c === "'") {
      i++;
      while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1;
      if (i >= text.length) return -1;
      i++;
    } else if (c === "[") {
      const long = longBracket(i);
      if (long === -1) return -1;
      i = long ?? i + 1;
    } else {
      if (c === "{") depth++;
      if (c === "}" && --depth === 0) return i + 1;
      i++;
    }
  }
  return -1;
}

/** What nginx makes of `\` and the character after it in a word or a string. */
function unescape(next: string): string {
  const one: Record<string, string> = { '"': '"', "'": "'", "\\": "\\", t: "\t", r: "\r", n: "\n" };
  return one[next] ?? `\\${next}`;
}

/** nginx's white space: space, tab, CR and LF, nothing else. */
const BLANK = /[ \t\r\n]/;

/**
 * Tokens as nginx's own tokenizer makes them: a `#` starts a comment and a quote a string only
 * where a token starts; in a word, `\` escapes the next character, `${` opens no block, and only
 * white space, `;` and `{` end it.
 */
function tokenize(text: string): { tokens: Token[]; problem: string | null } {
  const tokens: Token[] = [];
  let first: string | null = null;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (BLANK.test(c)) {
      i++;
    } else if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === ";" || c === "}") {
      tokens.push({ mark: c });
      first = null;
      i++;
    } else if (c === "{") {
      tokens.push({ mark: "{" });
      i++;
      if (first !== null && first.endsWith("_by_lua_block")) {
        i = luaBlockEnd(text, i);
        if (i < 0) return { tokens, problem: "has a *_by_lua_block that does not end" };
        tokens.push({ mark: "}" });
      }
      first = null;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let word = "";
      while (j < text.length && text[j] !== c) {
        if (text[j] === "\\" && j + 1 < text.length) {
          word += unescape(text[j + 1]);
          j += 2;
        } else {
          word += text[j++];
        }
      }
      if (j >= text.length) return { tokens, problem: "has a quote that is not closed" };
      tokens.push({ word });
      first ??= word;
      i = j + 1;
    } else {
      let j = i;
      let word = "";
      while (j < text.length && !BLANK.test(text[j]) && text[j] !== ";" && text[j] !== "{") {
        if (text[j] === "\\" && j + 1 < text.length) {
          word += unescape(text[j + 1]);
          j += 2;
          continue;
        }
        if (text[j] === "$" && text[j + 1] === "{") word += text[j++];
        word += text[j++];
      }
      tokens.push({ word });
      first ??= word;
      i = j;
    }
  }
  return { tokens, problem: null };
}

/** The directives of one file. A `}` that closes nothing is skipped and named. */
function parseFile(text: string): { directives: Directive[]; problem: string | null } {
  const { tokens, problem } = tokenize(text);
  let stray = false;
  const block = (start: number, top: boolean): [Directive[], number, boolean] => {
    const out: Directive[] = [];
    let words: string[] = [];
    let i = start;
    while (i < tokens.length) {
      const t = tokens[i++];
      if ("word" in t) {
        words.push(t.word);
      } else if (t.mark === "}") {
        if (!top) return [out, i, true];
        stray = true;
        words = [];
      } else if (t.mark === ";") {
        if (words.length > 0) out.push({ name: words[0], args: words.slice(1), block: null });
        words = [];
      } else {
        const [inner, next, closed] = block(i, false);
        out.push({ name: words[0] ?? "", args: words.slice(1), block: inner });
        words = [];
        i = next;
        if (!closed) return [out, i, false];
      }
    }
    return [out, i, top && words.length === 0];
  };
  const [directives, , complete] = block(0, true);
  return {
    directives,
    problem: problem ??
      (stray ? "has a } that closes nothing" : complete ? null : "ends inside a block"),
  };
}

/**
 * `glob(3)`'s match of a path: `*`, `?` and `[…]` stay in a name and skip a leading dot. null for
 * a pattern this cannot read, such as a range that runs backwards.
 */
function globRegExp(pattern: string): RegExp | null {
  const name = (part: string) => {
    let re = /^[*?[]/.test(part) ? "(?!\\.)" : "";
    for (let i = 0; i < part.length; i++) {
      const c = part[i];
      const close = c === "[" ? part.indexOf("]", i + 2) : -1;
      if (c === "*") {
        re += "[^/]*";
      } else if (c === "?") {
        re += "[^/]";
      } else if (close > 0) {
        const set = part.slice(i + 1, close).replace(/^!/, "^").replace(/[\\\]]/g, "\\$&");
        re += `[${set}]`;
        i = close;
      } else {
        re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    return re;
  };
  try {
    return new RegExp(`^${pattern.split("/").map(name).join("/")}$`);
  } catch {
    return null;
  }
}

/** The files of an `nginx -T` dump, in order; one file without a path when there is no marker. */
function splitDump(text: string): { path: string | null; text: string }[] {
  const files: { path: string | null; text: string }[] = [];
  let current: { path: string | null; lines: string[] } | null = null;
  for (const line of text.split("\n")) {
    const m = /^# configuration file (.+):$/.exec(line);
    if (m) {
      if (current) files.push({ path: current.path, text: current.lines.join("\n") });
      current = { path: m[1], lines: [] };
    } else {
      current ??= { path: null, lines: [] };
      current.lines.push(line);
    }
  }
  if (current) files.push({ path: current.path, text: current.lines.join("\n") });
  return files.filter((f) => f.path !== null || f.text.trim() !== "");
}

export function parseNginxConf(text: string): NginxConf {
  const conf: NginxConf = {
    servers: [],
    upstreams: new Map(),
    httpClientMaxBodySize: null,
    problems: [],
  };
  const problem = (line: string) => {
    if (!conf.problems.includes(line)) conf.problems.push(line);
  };
  const files = splitDump(text);
  if (files.length === 0) return conf;
  const parsed = new Map<string, Directive[]>();
  for (const f of files) {
    const p = parseFile(f.text);
    if (p.problem) problem(`${f.path ?? "nginx -T's output"} ${p.problem}`);
    if (f.path !== null && !parsed.has(f.path)) parsed.set(f.path, p.directives);
    if (f.path === null) parsed.set("", p.directives);
  }
  const main = files[0].path ?? "";
  const prefix = main.replace(/[^/]*$/, "");
  const reached = new Set([main]);

  const expand = (file: string, dirs: Directive[], depth: number): Directive[] =>
    dirs.flatMap((d) => {
      if (d.name !== "include" || d.block !== null || d.args.length !== 1) {
        return [d.block ? { ...d, block: expand(file, d.block, depth) } : d];
      }
      if (depth >= MAX_INCLUDE_DEPTH) {
        problem(`${file} has includes nested more than ${MAX_INCLUDE_DEPTH} deep`);
        return [];
      }
      const pattern = d.args[0].startsWith("/") ? d.args[0] : `${prefix}${d.args[0]}`;
      const glob = /[*?[]/.test(pattern);
      const re = glob ? globRegExp(pattern) : null;
      if (glob && re === null) {
        problem(`include ${d.args[0]} is a pattern discover could not read`);
        return [];
      }
      const names = [...parsed.keys()].filter((p) => p !== "" && (re ? re.test(p) : p === pattern))
        .sort();
      if (names.length === 0 && !glob) {
        problem(`include ${d.args[0]} names no file that nginx -T printed`);
      }
      return names.flatMap((p) => {
        reached.add(p);
        return expand(p, parsed.get(p)!, depth + 1);
      });
    });
  const directives = expand(main, parsed.get(main)!, 0);
  for (const p of parsed.keys()) {
    if (!reached.has(p)) {
      problem(`nginx -T printed ${p}, but no include that discover read names it`);
    }
  }

  const inServer = (server: NginxServer, dirs: Directive[], depth: number) => {
    for (const d of dirs) {
      const first = d.args[0] ?? null;
      if (d.name === "listen") server.listen.push(d.args.join(" "));
      else if (d.name === "server_name" && depth === 0) server.serverNames.push(...d.args);
      else if (d.name === "ssl_certificate" && depth === 0) server.sslCertificate = first;
      else if (d.name === "ssl_certificate_key" && depth === 0) server.sslCertificateKey = first;
      else if (d.name === "proxy_pass" && first) server.proxyPasses.push(first);
      else if (d.name === "client_max_body_size" && first) {
        if (depth === 0) server.clientMaxBodySize = first;
        else server.clientMaxBodySize ??= first;
      }
      if (d.block) inServer(server, d.block, depth + 1);
    }
  };

  const walk = (dirs: Directive[]) => {
    for (const d of dirs) {
      if (d.name === "upstream" && d.block && d.args[0]) {
        conf.upstreams.set(
          d.args[0],
          d.block.filter((s) => s.name === "server" && s.args[0]).map((s) => s.args[0]),
        );
      } else if (d.name === "server" && d.block) {
        const server: NginxServer = {
          listen: [],
          serverNames: [],
          sslCertificate: null,
          sslCertificateKey: null,
          clientMaxBodySize: null,
          proxyPasses: [],
        };
        inServer(server, d.block, 0);
        conf.servers.push(server);
      } else if (d.name === "client_max_body_size" && d.args[0]) {
        conf.httpClientMaxBodySize = d.args[0];
      } else if (d.name === "http" && d.block) {
        walk(d.block);
      }
    }
  };
  walk(directives);
  return conf;
}
