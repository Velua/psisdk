// The page's side of the tester. A test module's `psibase` imports are bound
// to the tester's exports of the same names. The tester reads and writes the
// test module's memory through the functions given here and never holds it.

const kinds = [undefined, "exit", "assert", "memory", "std"];

export class TesterFailure extends Error {
  constructor(kind, text, code) {
    super(text);
    this.name = "TesterFailure";
    this.kind = kind;
    this.code = code;
  }
}

// `tester`: the compiled tester, a WebAssembly.Module.
// `memory`: gives the test module's WebAssembly.Memory, once it has one.
// `say(stream, bytes)`: 1 standard output, 2 standard error, 3 a log record.
// Returns the `psibase` imports for one test module. Chains made through
// them live until the returned object is dropped.
export function bindTester(tester, { memory, say = () => {} }) {
  let failure;
  let x;
  const guest = () => new Uint8Array(memory().buffer);
  const own = (at, len) => new Uint8Array(x.memory.buffer, at >>> 0, len >>> 0);
  const unused = (name) => () => {
    throw Error("The tester has no " + name);
  };
  x = new WebAssembly.Instance(tester, {
    guest: {
      size: () => memory().buffer.byteLength,
      read(at, len, to) {
        own(to, len).set(guest().subarray(at >>> 0, (at >>> 0) + (len >>> 0)));
      },
      write(at, from, len) {
        guest().set(own(from, len), at >>> 0);
      },
      fail(kind, text, len) {
        failure =
          kind === 1
            ? new TesterFailure("exit", "exit", len | 0)
            : new TesterFailure(kinds[kind] ?? "std", new TextDecoder().decode(own(text, len)));
      },
      say(stream, text, len) {
        say(stream, own(text, len).slice());
      },
      random(to, len) {
        // One call fills at most 65,536 bytes.
        for (let done = 0; done < len >>> 0; done += 65536)
          crypto.getRandomValues(own(to + done, Math.min(65536, (len >>> 0) - done)));
      },
    },
    clock: { monotonic_ms: () => performance.now(), unix_ms: () => Date.now() },
    pager: { read: unused("pager"), write: unused("pager"), flush: unused("pager") },
  }).exports;
  const psibase = {};
  for (const [name, call] of Object.entries(x)) {
    if (typeof call !== "function") continue;
    psibase[name] = (...args) => {
      const result = call(...args);
      if (failure) {
        const thrown = failure;
        failure = undefined;
        throw thrown;
      }
      return result;
    };
  }
  return psibase;
}
