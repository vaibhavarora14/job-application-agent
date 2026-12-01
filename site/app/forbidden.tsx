"use client";

// vinext's built-in 403 page, unchanged, as a client reference so its markup is not
// serialized into every page's RSC payload (#317). Nothing calls forbidden() today.
export { default } from "vinext/shims/default-forbidden";
