// Loaded only in the disposable verifier child process. Avoid relying on
// a machine-specific resolver for *.localhost or contacting external DNS.
import dns from "node:dns";
const lookup = dns.lookup;
dns.lookup = (name, ...args) => {
  if (name !== "appstore.localhost" && name !== "ipfs.localhost")
    throw Error("Unexpected test hostname " + name);
  return lookup("127.0.0.1", ...args);
};
