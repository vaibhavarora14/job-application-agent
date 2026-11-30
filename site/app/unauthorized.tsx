"use client";

// vinext's built-in 401 page, unchanged, as a client reference so its markup is not
// serialized into every page's RSC payload (#317). Nothing calls unauthorized() today.
export { default } from "vinext/shims/default-unauthorized";
