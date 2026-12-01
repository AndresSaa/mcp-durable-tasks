import { defineConfig } from "tsup";

export default defineConfig({
  // SQLite is a builtin that requires the node: prefix.
  removeNodeProtocol: false,
});
