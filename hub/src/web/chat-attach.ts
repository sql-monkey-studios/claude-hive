// Client-side checks for a chat image, so a bad file gets a clear error before the upload. The server checks again, by content.
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** an error message for a file that can't be attached, or null when it can */
export function imageProblem(file: { name: string; type: string; size: number }): string | null {
  if (!IMAGE_TYPES.includes(file.type)) return `${file.name || "That file"} isn't a png, jpg, gif or webp image`;
  if (file.size > MAX_IMAGE_BYTES)
    return `${file.name || "That image"} is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_IMAGE_BYTES / 1024 / 1024} MB`;
  if (file.size === 0) return `${file.name || "That file"} is empty`;
  return null;
}
