import { registerHooks } from "node:module";

// Must be imported before anything that loads undici: later `undici` imports resolve to undici__v7.
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "undici" || specifier.startsWith("undici/")) {
			return nextResolve(specifier.replace(/^undici/, "undici__v7"), context);
		}
		return nextResolve(specifier, context);
	},
});
