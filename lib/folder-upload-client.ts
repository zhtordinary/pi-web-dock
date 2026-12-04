export interface UploadSelection {
  files: File[];
  tree?: { paths: string[]; directories: string[] };
}

export function pickedFolderUpload(files: File[]): UploadSelection {
  if (!files.length) return { files };
  const paths = files.map((file) => file.webkitRelativePath);
  if (paths.some((name) => !name.includes("/"))) throw new Error("Folder paths are not available in this browser");
  const directories = [...new Set(paths.map((name) => name.split("/", 1)[0]))];
  const visible = paths.flatMap((name, index) => name.split("/").slice(1).some((part) => part.startsWith(".")) ? [] : [index]);
  return { files: visible.map((index) => files[index]), tree: { paths: visible.map((index) => paths[index]), directories } };
}

export async function pickedDirectoryUpload(root: FileSystemDirectoryHandle): Promise<UploadSelection> {
  const handles: FileSystemFileHandle[] = [];
  const paths: string[] = [];
  const directories: string[] = [];
  async function visit(handle: FileSystemHandle, name: string, depth: number): Promise<void> {
    if (depth > 32 || handles.length + directories.length >= 4096) throw new Error("Too many items or levels in folder upload");
    if (handle.kind === "file") {
      handles.push(handle as FileSystemFileHandle);
      paths.push(name);
      return;
    }
    directories.push(name);
    const directory = handle as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
    for await (const child of directory.values()) {
      if (!child.name.startsWith(".")) await visit(child, `${name}/${child.name}`, depth + 1);
    }
  }
  await visit(root, root.name, 1);
  const files = new Array<File>(handles.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(16, handles.length) }, async () => {
    while (cursor < handles.length) {
      const index = cursor++;
      files[index] = await handles[index].getFile();
    }
  }));
  return { files, tree: { paths, directories } };
}

export async function droppedUpload(transfer: DataTransfer): Promise<UploadSelection> {
  // The drag data store is readable only during the drop event.
  const items = Array.from(transfer.items).filter((item) => item.kind === "file").map((item) => ({
    entry: item.webkitGetAsEntry?.(), file: item.getAsFile(),
  }));
  if (!items.some(({ entry }) => entry?.isDirectory)) return { files: Array.from(transfer.files) };

  const files: File[] = [];
  const paths: string[] = [];
  const directories: string[] = [];
  function addFile(file: File, name: string) {
    files.push(file);
    paths.push(name);
  }
  async function visit(entry: FileSystemEntry, name: string, depth: number) {
    if (depth > 32 || files.length + directories.length >= 4096) throw new Error("Too many items or levels in folder upload");
    if (entry.isFile) {
      addFile(await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)), name);
      return;
    }
    if (!entry.isDirectory) throw new Error("Cannot read one or more dropped items");
    directories.push(name);
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const child of batch) {
        if (!child.name.startsWith(".")) await visit(child, `${name}/${child.name}`, depth + 1);
      }
    }
  }
  for (const { entry, file } of items) {
    if (entry) await visit(entry, entry.name, 1);
    else if (file) addFile(file, file.name);
    else throw new Error("Cannot read one or more dropped items");
  }
  return { files, tree: { paths, directories } };
}
