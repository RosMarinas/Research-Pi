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
async function visionBlob(project, file) {
  const res = await fetch(imageURL(project, file.path));
  if (!res.ok) throw Error("Unable to read " + file.name);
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
  return blob;
}

export async function visionAttachments(project, files, asPaths = false) {
  const images = files.filter(f => f.mime);
  if (images.length > 4) throw Error("Attach at most 4 images per message");
  return Promise.all(images.map(async file => {
    if (asPaths && file.size <= 1200000) return file.path;
    const blob = await visionBlob(project, file);
    if (asPaths) return (await stage(project, new File([blob], "vision-preview.jpg", {type:blob.type}))).path;
    return {mimeType:blob.type, data:await asBase64(blob)};
  }));
}
