import assert from "node:assert/strict";
import {consumer,ticketSchema} from "./fixture-providers.mjs";
import {catalogSchemas} from "../interface-project.mjs";
import test from "node:test";
import { generateBindings } from "../interface-bindings.mjs";
import { PsszSchema } from "../sdk/pql/pssz.js";

const app=await consumer("tickets");
const store=await consumer("appstore");
const catalog={...await catalogSchemas(store),...await catalogSchemas(app)};
const bindings=service=>app.get("deps/"+service+"/bindings.json") ?? store.get("deps/"+service+"/bindings.json");
const pack = (value) => new TextEncoder().encode(JSON.stringify(value));
const read = (files, path) => new TextDecoder().decode(files.get(path));
const byName = (s, name) => s.types.types.find((t) => t.name === name).type;
const tickets = await ticketSchema("tickets");

test("a generated dependency is self-contained and independent of declaration ordering", () => {
  const files = generateBindings(pack(tickets));
  const reordered = structuredClone(tickets);
  reordered.types.types.reverse();
  reordered.actions = Object.fromEntries(
    Object.entries(tickets.actions).reverse(),
  );
  assert.deepEqual(generateBindings(pack({ schema: reordered })), files);
  assert.equal(files.has("vectors/pssz.json"), false);
  const header = read(files, "cpp/include/services/user/Tickets.hpp");
  assert.match(header, /namespace pside::interfaces::tickets/);
  assert.match(
    header,
    /static constexpr auto service = psibase::AccountNumber\("tickets"\)/,
  );
  assert.match(header, /std::vector<Price> prices/);
  assert.match(header, /method\(create, attr\(title, utf8\)/);
  assert.match(header, /matches_required\(\)/);
  const rust = read(files, "rust/src/lib.rs");
  assert.match(
    rust,
    /#\[psibase::service\(name = "tickets", dispatch = false\)\]/,
  );
  assert.match(rust, /prices: Vec<Price>/);
  assert.match(rust, /pub amount: u64/);
  assert.match(read(files, "rust/Cargo.toml"), /name = "pside-tickets"/);
  assert.match(
    read(files, "typescript/index.d.ts"),
    /prices: ReadonlyArray<Price>/,
  );
});

test("RPC, verifier, token newtypes, history streams and keyword names retain their ABI", async () => {
  const rpc = generateBindings(pack(await ticketSchema("tickets-query")));
  assert.match(
    read(rpc, "cpp/include/services/user/TicketsSub1.hpp"),
    /psio::spec::default_val<200>/,
  );
  assert.match(read(rpc, "rust/src/lib.rs"), /#\[psio\(default = 200\)\]/);
  const verify = generateBindings(pack(await ticketSchema("tickets-validate")));
  assert.match(read(verify, "rust/src/lib.rs"), /fn verifySys\(/);
  const tokens = generateBindings(pack(catalog.tokens),{bindings:bindings("tokens")});
  assert.match(read(tokens, "rust/src/lib.rs"), /pub struct Kind\(pub u8\);/);
  assert.match(
    read(tokens, "cpp/include/services/user/Tokens.hpp"),
    /PSIO_REFLECT\(TokensKind, transparent\(\), value\)/,
  );
  const store = generateBindings(pack(catalog.appstore));
  assert.match(
    read(store, "rust/src/lib.rs"),
    /pub type Audience = psibase::Audience;/,
  );
  const relay = generateBindings(pack({...tickets, service:"relay",actions:{register:tickets.actions.open}}));
  const header = read(relay, "cpp/include/services/user/Relay.hpp");
  assert.match(header, /register_\(/);
  assert.match(
    header,
    /static_assert\(psio::reflect<Relay>::method_name<\d+> == "register"\);/,
  );
});

test("the locked provider exports emit checked test vectors including invalid encodings", () => {
  for (const s of [...Object.values(catalog), tickets]) {
    const files = generateBindings(pack(s), { vectors: true, bindings:bindings(s.service) });
    const codec = PsszSchema.fromJson(JSON.stringify(s.types));
    const vectors = JSON.parse(read(files, "vectors/pssz.json"));
    assert.equal(vectors.service, s.service);
    assert.deepEqual(
      Object.keys(vectors.actions).sort(),
      Object.keys(s.actions).sort(),
    );
    for (const [name, v] of Object.entries(vectors.actions)) {
      for (const key of ["params", "result"]) {
        const def = s.actions[name][key];
        if (!def) {
          assert.equal(v[key], null);
          continue;
        }
        const type = codec.type(def.value.Type.type);
        const { validHex, invalidHex, ijson } = v[key];
        assert.equal(type.psszToJson(Buffer.from(validHex, "hex")), ijson);
        if (invalidHex != null)
          assert.equal(type.validate(Buffer.from(invalidHex, "hex")).ok, false);
      }
    }
    if (s === tickets)
      assert.deepEqual(vectors.actions.open.params, {
        ijson: '{"token":1}',
        validHex: "0401000000",
        invalidHex: "04010000",
      });
  }
});

test("untrusted schemas cannot inject source, paths, unknown adapters or recursive payloads", () => {
  const rejects = (edit, expected) => {
    const copy = structuredClone(tickets);
    edit(copy);
    assert.throws(() => generateBindings(pack(copy)), expected);
  };
  rejects((s) => (s.service = "../account"), /invalid service account/);
  rejects(
    (s) => (s.actions['test"); static_assert(false);'] = s.actions.open),
    /identifier/,
  );
  rejects(
    (s) => (byName(s, "Price").value.Object.members[0].name = "x; #include"),
    /identifier/,
  );
  rejects(
    (s) => (byName(s, "Price").value.Object.members[0].name = "amount"),
    /duplicate member/,
  );
  rejects(
    (s) =>
      byName(s, "Price").value.Object.members[0].attributes.push({
        name: "default",
        value: "0); extern",
      }),
    /invalid size/,
  );
  rejects((s) => s.types.types.push(s.types.types[0]), /duplicate type/);
  rejects(
    (s) => (byName(s, "Price").value = { Type: { type: "Price" } }),
    /recursive type/,
  );
  rejects(
    (s) => (byName(s, "AccountNumber").value.Custom.id = "unregistered"),
    /unsupported custom type/,
  );
  rejects((s) => s.types.ir_version++, /versioned types/);
  assert.throws(
    () => generateBindings(new Uint8Array(2 * 1024 * 1024 + 1)),
    /schema too large/,
  );
});

test("provider wrapper names require the correct account, header, and wire shape", () => {
  const schema=pack(catalog.tokens);
  const original=JSON.parse(new TextDecoder().decode(bindings("tokens")));
  assert.throws(()=>generateBindings(schema),/unsupported custom type/);
  for (const change of [
    b=>b.service="another",
    b=>b.custom.AccountNumber=b.custom.Tag,
    b=>b.custom.Tag.header="../private.hpp",
    b=>b.custom.Tag.cpp="std::size_t; static int x",
    b=>b.custom.Tag.rust="types::Word()",
    b=>b.custom.Tag.wire="u8",
    b=>b.custom.Tag.typescript="any",
  ]) {
    const copy=structuredClone(original);
    change(copy);
    assert.throws(()=>generateBindings(schema,{bindings:pack(copy)}),/Service bindings/);
  }
});
