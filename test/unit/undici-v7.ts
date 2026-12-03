import "../helpers/undici-v7.ts";

// Dynamic import: static imports would resolve `undici` before the hook above is registered.
const { suite } = await import("../helpers/suite.ts");
suite(7);
