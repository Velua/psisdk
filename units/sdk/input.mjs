import { localInput } from "../project.mjs";
// Generated Wasm bindings name their sibling files as "./swc.wasm".
// Accept that prefix and keep the normalized SDK-relative path validation.
export const bytes = path => localInput("sdk/" + path.replace(/^\.\//,""));
