const READERS = new Set(["true", "false", "echo", "printf", "pwd", "cd", "ls", "cat", "head", "tail", "wc", "grep", "cut", "tr", "stat", "diff", "test", "["]);
const GIT_READERS = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "describe"]);
// Not -c or --config-env: a setting such as diff.external names a program that git runs.
const GIT_VALUES = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);
const FIX = /^(?:--(?:fix|write|output-file|cache|cache-location)(?:=|$)|-w$)/;
// getopt_long takes a long option cut short: `--outp=f` is `--output=f`.
const abbreviates = (names: readonly string[]) => (arg: string) => /^--[^=]/.test(arg) && names.some((name) => name.startsWith(arg.slice(2).split("=")[0]));

function readsOnly(program: string, args: string[]): boolean {
  const runner = program === "npx" || program === "bunx" ? 1
    : /^(?:npm exec|pnpm (?:exec|dlx)|yarn (?:exec|dlx)|bun x)$/.test(`${program} ${args[0]}`) ? 2 : 0;
  if (runner) {
    program = args[runner - 1];
    if (!/^(?:tsc|pytest|eslint|prettier|black|gofmt)$/.test(program)) return false;
    args = args.slice(runner);
  }
  const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
  if (READERS.has(program)) return true;
  if (has(/\$/)) return false;
  switch (program) {
    case "git": {
      let i = 0;
      while (args[i]?.startsWith("-")) {
        const arg = args[i];
        if (GIT_VALUES.has(arg)) i += 2;
        else if (/^(?:-C.+|--(?:git-dir|work-tree|namespace|super-prefix)=.+|--no-pager|--no-optional-locks)$/.test(arg)) i++;
        else return false;
      }
      return GIT_READERS.has(args[i]) && !has(/^--(?:output|ext-diff)(?:=|$)/);
    }
    case "rg": return !has(/^--(?:pre|hostname-bin)(?:=|$)/);
    case "sed": return !has(/^-[^-]*[ief]/) && !args.some(abbreviates(["in-place", "expression", "file"]))
      && /^\s*(?:[\d$]+(?:,[\d$]+)?)?[pqd]\s*$/.test(args.find((arg) => !arg.startsWith("-")) ?? "");
    case "find": return !has(/^-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)$/);
    case "sort": return !has(/^-[^-]*o/) && !args.some(abbreviates(["output", "compress-program"]));
    // The operand after the input is the file uniq writes. BSD's takes no option behind the input, so `uniq in -c` writes a file `-c`.
    case "uniq": {
      const long = abbreviates(["skip-fields", "skip-chars", "check-chars"]);
      let i = 0;
      while (args[i]?.startsWith("-")) i += /^-[cdDiuz]*[fsw]$/.test(args[i]) || (long(args[i]) && !args[i].includes("=")) ? 2 : 1;
      return !has(/^--?$/) && args.length - i < 2;
    }
    case "curl": return !has(/^--(?:out|expand|remote|dump|cookie|trace|stderr|etag|hsts|alt-svc|libcurl|config|next)|^-[^-]*[oOJDcK]/)
      // A write-out format can write files with %output{}; one read from a file cannot be checked here.
      && !has(/%output\{|^(?:-[^-]*w|--wr[\w-]*=)@/) && !args.some((arg, i) => /^(?:-[^-]*w|--wr[\w-]*)$/.test(arg) && args[i + 1]?.startsWith("@"));
    case "npm": case "pnpm": case "yarn": case "bun":
      return !has(FIX) && (args[0] === "test" || (args[0] === "run" && /^(?:test(?::[\w:-]+)?|typecheck|lint)$/.test(args[1] ?? "")));
    case "make": return args.length === 1 && /^(?:test|check)$/.test(args[0]);
    case "go": return args[0] === "test" && !has(/^--?(?:c|exec|toolexec|o|coverprofile|cpuprofile|memprofile|blockprofile|mutexprofile|trace)(?:=|$)/);
    case "cargo": return args[0] === "test" || (args[0] === "fmt" && args.includes("--check"));
    case "tsc": return args.includes("--noEmit") && !has(/^(?:false|--?(?:build|b|incremental|i|composite|tsBuildInfoFile|generateTrace|generateCpuProfile))$/i);
    case "pytest": return !has(/^--(?:junit-?xml|log-file|cov-report|snapshot-update)(?:=|$)/);
    case "eslint": return !has(FIX) && !has(/^-o/);
    case "prettier": case "black": return args.includes("--check") && !has(FIX);
    case "gofmt": return !has(/^--?w(?:=|$)/);
    default: return false;
  }
}

/** The worker tools that run their `command` in a shell. */
export const runsShell = (tool: string) => tool === "bash" || tool === "pi-background";

/** Only recognized reads and check commands skip the test gate. Unsupported syntax counts as a possible write. */
export function bashMayWrite(command: string): boolean {
  let i = 0;
  function list(nested: boolean, depth: number): boolean {
    if (depth > 32) return true;
    let words: string[] = [], word: string | undefined;
    const flush = () => { if (word !== undefined) words.push(word); word = undefined; };
    const writes = () => {
      flush();
      // An assignment can name the program that runs (PATH, GIT_EXTERNAL_DIFF), also for the commands after it.
      const result = words.length > 0 && (/^\w+=/.test(words[0]) || !readsOnly(words[0], words.slice(1)));
      words = [];
      return result;
    };
    const sub = () => { i += 2; return list(true, depth + 1); };
    while (i < command.length) {
      const c = command[i];
      if (command.startsWith("$(", i)) {
        if (sub()) return true;
        word = (word ?? "") + "$()";
        continue;
      }
      if (c === "'" || c === '"') {
        word ??= "";
        i++;
        while (i < command.length && command[i] !== c) {
          if (c === '"') {
            if (command.startsWith("$(", i)) { if (sub()) return true; word += "$()"; continue; }
            if (command[i] === '\\') { i++; if (i === command.length) return true; }
            else if (command[i] === "\x60") return true;
          }
          word += command[i++];
        }
        if (i++ === command.length) return true;
        continue;
      }
      if (c === "\\") {
        if (++i === command.length) return true;
        if (command[i] !== "\n") word = (word ?? "") + command[i];
        i++;
        continue;
      }
      if (c === "\x60") return true;
      if (c === "#" && word === undefined) { while (i < command.length && command[i] !== "\n") i++; continue; }
      if (c === "(" || c === ")" || c === "{" || c === "}") {
        if (c === ")" && nested) { i++; return writes(); }
        return true;
      }
      if (c === "<" || c === ">" || command.startsWith("&>", i)) {
        if (command[i + 1] === "(" && c !== "&") {
          if (sub()) return true;
          word = (word ?? "") + "$()";
          continue;
        }
        if (word !== undefined && /^\d+$/.test(word)) word = undefined;
        flush();
        const redirect = /^(?:>>?\s*\/dev\/null(?=[\s;|&)]|$)|[<>]&[\d-]+(?=[\s;|&)]|$)|<\s*[^\s<>;&|()'"$\x60]+(?=[\s;|&)]|$))/.exec(command.slice(i));
        if (!redirect) return true;
        i += redirect[0].length;
        continue;
      }
      if (/[;|&\n]/.test(c)) { if (writes()) return true; }
      else if (/\s/.test(c)) flush();
      else word = (word ?? "") + c;
      i++;
    }
    return nested || writes();
  }
  return list(false, 0);
}
