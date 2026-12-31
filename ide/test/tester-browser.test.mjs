import assert from "node:assert/strict";
import test from "node:test";
import { testerNetwork } from "../tester-browser.mjs";

const at = (host, protocol = "https:") => ({ host, protocol });

test("a network's PsiDE names the network it is served by", () => {
  assert.equal(testerNetwork(at("pside.example.net")), "https://example.net");
  assert.equal(testerNetwork(at("pside.devchain.localhost:8793")), "https://devchain.localhost:8793");
  assert.equal(testerNetwork(at("pside.localhost:8080", "http:")), "http://localhost:8080");
});

test("no other page names a network", () => {
  for (const host of ["127.0.0.1:8080", "localhost:8080", "home.example.net", "example.net", "pside", ""])
    assert.equal(testerNetwork(at(host)), undefined, host);
  // Node has no location: neither has a program that only checks a folder.
  assert.equal(testerNetwork(), undefined);
});
