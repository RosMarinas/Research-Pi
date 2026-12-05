// Keep the original file available to project tools; size the inline vision copy for the Host transport.
export const imageURL = (project, path) =>
  "/api/projects/" + project + "/image?path=" + encodeURIComponent(path);
export async function stage(project, file) {
  if (file.size > 64 * 1024 * 1024) throw Error(file.name + " exceeds 64 MiB");
  const res = await fetch(
    "/api/projects/" +
      project +
      "/upload?name=" +
      encodeURIComponent(file.name),
    { method: "POST", body: file },
  );
  const value = await res.json();
  if (!res.ok) throw Error(value.error || "Upload failed");
  return value;
}
const asBase64 = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(r.error);
    r.onload = () => resolve(r.result.slice(r.result.indexOf(",") + 1));
    r.readAsDataURL(blob);
  });
export async function nativeImages(project, files) {
  const images = files.filter((f) => f.mime);
  if (images.length > 4) throw Error("Leader accepts at most 4 images per message");
  return Promise.all(
    images.map(async (f) => {
      const res = await fetch(imageURL(project, f.path));
      if (!res.ok) throw Error("Unable to read " + f.name);
      let blob = await res.blob();
      if (blob.size > 1200000) {
        const bitmap = await createImageBitmap(blob);
        const ratio = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
        canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        blob = await new Promise((resolve, reject) =>
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(Error("Failed to create image preview"))),
            "image/jpeg",
            0.74,
          ),
        );
      }
      return { mimeType: blob.type, data: await asBase64(blob) };
    }),
  );
}
