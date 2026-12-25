const fs = require("node:fs");
const { Readable } = require("node:stream");
const { ENOENT } = require("node:os").constants.errno;

const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const MAX_ENTRIES = 4096;
const isGitName = (name) => name.toLowerCase() === ".git";
const dirStat = (name) => fs.statSync(name, { bigint: true });
const linkStat = (name) => fs.lstatSync(name, { bigint: true });
const fdStat = (fd) => fs.fstatSync(fd, { bigint: true });
const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const sameDirectory = (a, b) => a.isDirectory() && b.isDirectory() && sameEntry(a, b);

class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readTree(form, maxBytes) {
  const manifests = form.getAll("tree");
  const files = form.getAll("files");
  const invalid = () => { throw new UploadError(400, "Invalid folder upload manifest"); };
  if (manifests.length !== 1 || typeof manifests[0] !== "string" || manifests[0].length > 1024 * 1024) invalid();
  let manifest;
  try { manifest = JSON.parse(manifests[0]); } catch { invalid(); }
  const { paths, directories } = manifest ?? {};
  if (!Array.isArray(paths) || paths.length !== files.length || !Array.isArray(directories) || !directories.length
    || paths.length + directories.length > MAX_ENTRIES || files.some((file) => typeof file === "string")) invalid();
  if (files.reduce((total, file) => total + file.size, 0) > maxBytes) {
    throw new UploadError(413, "Uploads must total 100MB or less");
  }

  const root = new Map();
  const declared = new Set();
  let count = 0;
  function add(relative, file) {
    if (typeof relative !== "string" || relative.length > 1024 || declared.has(relative)) invalid();
    declared.add(relative);
    const parts = relative.split("/");
    if (parts.length > 32 || parts.some((name) => !name || name === "." || name === ".." || isGitName(name)
      || /[\\\x00-\x1f\x7f]/u.test(name) || !name.isWellFormed() || Buffer.byteLength(name) > 255)) invalid();
    let directory = root;
    for (const [index, name] of parts.entries()) {
      const value = index === parts.length - 1 ? file : null;
      if (!directory.has(name)) {
        if (++count > MAX_ENTRIES) invalid();
        directory.set(name, value ?? new Map());
      } else if (value || !(directory.get(name) instanceof Map)) invalid();
      directory = directory.get(name);
    }
  }
  for (const directory of directories) add(directory, null);
  for (const [index, file] of files.entries()) add(paths[index], file);
  if (root.size > 128) invalid();
  return root;
}

function entryExists(name) {
  try { linkStat(name); return true; } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

// Resolve each descendant from a verified, held parent. On macOS the ACL
// must also be absent: mode bits do not represent Darwin's extended grants.
function openStagingParent(candidates, target, enter, aclFree) {
  const uid = BigInt(process.getuid());
  let overflowRoot = false;
  try {
    const map = fs.readFileSync("/proc/self/uid_map", "utf8").trim().split("\n");
    overflowRoot = map.length === 1 && !/^0\s+0\s+/.test(map[0]);
  } catch { /* non-Linux or no user namespace map */ }
  const systemOwner = (stat) => stat.uid === 0n || (overflowRoot && stat.uid === 65534n);
  function check(fd) {
    const stat = fdStat(fd);
    if (!stat.isDirectory() || (!systemOwner(stat) && stat.uid !== uid)
      || ((stat.mode & 0o022n) && !(systemOwner(stat) && (stat.mode & 0o1000n))) || !aclFree(fd)) {
      throw new Error("Unprotected temporary directory");
    }
    return stat;
  }
  for (const candidate of candidates) {
    let fd;
    try {
      const parts = fs.realpathSync(candidate).split("/").filter(Boolean);
      fd = fs.openSync("/", DIR_FLAGS);
      let stat = check(fd);
      for (const part of parts) {
        const parent = fd;
        enter(parent);
        fd = fs.openSync(part, DIR_FLAGS);
        fs.closeSync(parent);
        stat = check(fd);
      }
      if (stat.dev === target.dev && !sameDirectory(stat, target)) {
        enter(fd);
        fs.accessSync(".", fs.constants.W_OK | fs.constants.X_OK);
        return fd;
      }
    } catch { /* try the other service-owned location */ }
    if (fd !== undefined) fs.closeSync(fd);
  }
  throw new UploadError(422, "Folder upload needs a protected temporary directory on the destination filesystem");
}

// The parent is already held and protected. Remember the newly created
// directory before opening it, so a failed open can still remove our empty dir.
function openCreatedDirectory(name, verify = () => true) {
  const stat = linkStat(name);
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid())) throw new Error("Upload staging directory changed");
  let fd;
  try {
    fd = fs.openSync(name, DIR_FLAGS);
    if (!sameDirectory(fdStat(fd), stat) || !verify(fd, stat)) throw new Error("Upload staging directory changed");
    return { fd, stat };
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      if (sameDirectory(linkStat(name), stat)) fs.rmdirSync(name);
    } catch { /* preserve unknown or nonempty entries and the original failure */ }
    throw error;
  }
}

async function upload() {
  const [directory, requestedDirectory, dev, ino, birthtime, contentType, strategy, maxBytes, ...stagingParents] = process.argv.slice(2);
  const targetChanged = "Upload directory changed during upload";
  const matchesTarget = (stat) => stat.isDirectory() && String(stat.dev) === dev && String(stat.ino) === ino
    && String(stat.birthtimeNs) === birthtime;
  const targetBound = () => {
    try {
      return matchesTarget(dirStat(requestedDirectory)) && fs.realpathSync(requestedDirectory) === directory;
    } catch { return false; }
  };
  if (!matchesTarget(dirStat(".")) || !targetBound()) throw new UploadError(409, targetChanged);
  if (directory.split("/").some(isGitName)) throw new UploadError(400, "Cannot upload into Git metadata");

  // EOF also follows an interrupted or over-limit transfer; only the parent can
  // confirm that the original request ended normally within the wire limit.
  const complete = process.connected ? new Promise((resolve) => {
    process.once("message", (message) => resolve(message === "complete"));
    process.once("disconnect", () => resolve(false));
  }) : false;
  let form;
  try {
    form = await new Response(Readable.toWeb(process.stdin), { headers: { "content-type": contentType } }).formData();
  } catch { throw new UploadError(400, "Invalid folder upload form"); }
  if (!await complete) throw new UploadError(400, "Incomplete folder upload");
  const tree = readTree(form, Number(maxBytes));
  if (!targetBound()) throw new UploadError(409, targetChanged);
  const conflicts = [...tree.keys()].filter(entryExists);
  if (strategy === "error" && conflicts.length) {
    return { status: 409, data: { error: "One or more items already exist", conflicts, nonReplaceable: conflicts } };
  }
  const skipped = [...conflicts];
  for (const name of skipped) tree.delete(name);
  const uploaded = [];
  const errors = [];
  if (!tree.size) return { status: 200, data: { uploaded, skipped, errors } };

  // This one-request worker pins its cwd, then uses held directory descriptors
  // for every subtree. The final rename is exclusive in the kernel on both OSes.
  const { dlopen, getInt32, setInt32 } = require("node:ffi");
  const mac = process.platform === "darwin";
  const renameSymbol = mac ? "renameatx_np" : "renameat2";
  const { lib, functions } = dlopen(null, {
    fchdir: { arguments: ["i32"], return: "i32" },
    [renameSymbol]: { arguments: ["i32", "buffer", "i32", "buffer", "u32"], return: "i32" },
    ...(mac ? {
      acl_get_fd_np: { arguments: ["i32", "i32"], return: "pointer" },
      acl_free: { arguments: ["pointer"], return: "i32" },
      __error: { arguments: [], return: "pointer" },
    } : {}),
  });
  const aclFree = (fd) => {
    if (!mac) return true;
    const errno = functions.__error();
    setInt32(errno, 0, 0);
    const acl = functions.acl_get_fd_np(fd, 0x100); // ACL_TYPE_EXTENDED
    if (acl === 0n) return getInt32(errno, 0) === ENOENT && fdStat(fd).nlink > 0n;
    functions.acl_free(acl);
    return false;
  };
  const enter = (fd) => {
    if (functions.fchdir(fd) !== 0) throw new Error("Could not enter held upload directory");
  };
  const targetFd = fs.openSync(".", DIR_FLAGS);
  let parentFd;
  let stage;
  let stageFd;
  let stageIdentity;
  let published = false;
  const staged = new Map();
  async function stageTree(contents, directoryFd, owned) {
    for (const [name, entry] of contents) {
      enter(directoryFd);
      if (entry instanceof Map) {
        fs.mkdirSync(name);
        const { fd, stat } = openCreatedDirectory(name);
        const children = new Map();
        try {
          owned.set(name, { stat, children });
          await stageTree(entry, fd, children);
        } finally { fs.closeSync(fd); }
      } else {
        const fd = fs.openSync(name, "wx");
        try {
          owned.set(name, { stat: fdStat(fd) });
          fs.writeFileSync(fd, Buffer.from(await entry.arrayBuffer()));
        } finally { fs.closeSync(fd); }
      }
    }
  }
  function requireOwned(name, stat) {
    if (!sameEntry(linkStat(name), stat)) throw new Error("Upload staging entry changed");
  }
  function removeStaged(owned, directoryFd) {
    // Never recurse by a name in the destination or unlink an untracked entry.
    for (const [name, { stat, children }] of owned) {
      enter(directoryFd);
      requireOwned(name, stat);
      if (!children) {
        fs.unlinkSync(name);
        continue;
      }
      const fd = fs.openSync(name, DIR_FLAGS);
      try {
        if (!sameDirectory(fdStat(fd), stat)) throw new Error("Upload staging directory changed");
        removeStaged(children, fd);
      } finally { fs.closeSync(fd); }
      enter(directoryFd);
      requireOwned(name, stat);
      fs.rmdirSync(name);
    }
  }
  try {
    parentFd = openStagingParent(stagingParents, fdStat(targetFd), enter, aclFree);
    enter(parentFd);
    stage = fs.mkdtempSync(".reader-folder-upload-");
    const opened = openCreatedDirectory(stage, (fd, stat) => {
      if ((stat.mode & 0o077n) || !aclFree(fd)) throw new UploadError(422, "Folder upload staging could not be kept private");
      return true;
    });
    stageFd = opened.fd;
    stageIdentity = opened.stat;
    try { await stageTree(tree, stageFd, staged); } catch (error) {
      if (error.code === "EEXIST") throw new UploadError(400, "Folder upload contains colliding names");
      throw error;
    }
    enter(targetFd);
    if (!targetBound()) throw new UploadError(409, targetChanged);
    for (const name of tree.keys()) {
      if (!targetBound()) {
        errors.push({ name, error: targetChanged });
        continue;
      }
      try {
        enter(stageFd);
        requireOwned(name, staged.get(name).stat);
        enter(targetFd);
        const cName = Buffer.from(`${name}\0`);
        const result = functions[renameSymbol](stageFd, cName, targetFd, cName, mac ? 4 : 1);
        if (result === 0) {
          staged.delete(name);
          published = true;
          if (targetBound()) uploaded.push(name);
          else errors.push({ name, error: "Item was saved to the original directory, which moved during upload" });
        } else if (strategy === "skip" && entryExists(name)) skipped.push(name);
        else throw new Error("Could not publish item");
      } catch {
        errors.push({ name, error: "Could not publish item without replacing existing data" });
      }
    }
  } finally {
    try {
      if (stageIdentity) {
        removeStaged(staged, stageFd);
        enter(parentFd);
        requireOwned(stage, stageIdentity);
        fs.rmdirSync(stage);
      }
    } catch (error) {
      if (!published) throw error;
      errors.push({ name: stage, error: "Could not clean private upload staging" });
    } finally {
      if (stageFd !== undefined) fs.closeSync(stageFd);
      if (parentFd !== undefined) fs.closeSync(parentFd);
      fs.closeSync(targetFd);
      lib.close();
    }
  }
  return { status: errors.length ? 207 : 200, data: { uploaded, skipped, errors } };
}

if (require.main === module) {
  upload().catch((error) => ({
    status: error instanceof UploadError ? error.status : 500,
    data: { error: error instanceof UploadError ? error.message : "Could not complete folder upload" },
  })).then((result) => {
    if (process.connected) process.disconnect();
    process.stdout.write(JSON.stringify(result));
  });
}

module.exports = { openCreatedDirectory };
