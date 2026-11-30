import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, imageProblem } from "../src/web/chat-attach";

describe("imageProblem", () => {
  it("accepts png, jpg, gif and webp up to the limit", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) expect(imageProblem({ name: "a", type, size: MAX_IMAGE_BYTES })).toBeNull();
  });
  it("names the file and the limit when it is rejected", () => {
    expect(imageProblem({ name: "x.svg", type: "image/svg+xml", size: 10 })).toMatch(/x\.svg isn't a png, jpg, gif or webp/);
    expect(imageProblem({ name: "big.png", type: "image/png", size: MAX_IMAGE_BYTES + 1 })).toMatch(/limit is 5 MB/);
    expect(imageProblem({ name: "e.png", type: "image/png", size: 0 })).toMatch(/empty/);
  });
});
