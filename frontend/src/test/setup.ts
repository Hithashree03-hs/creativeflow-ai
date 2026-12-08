import "@testing-library/jest-dom/vitest";

// jsdom does not implement scrollIntoView natively
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
