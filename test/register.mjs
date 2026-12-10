import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
      if (!isRelative || error?.code !== "ERR_MODULE_NOT_FOUND") {
        throw error;
      }
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        try {
          return nextResolve(`${specifier}${ext}`, context);
        } catch {
          // try next candidate
        }
      }
      throw error;
    }
  },
});
