import { SANDBOX_PINNED_WALK_PYTHON } from "./fs-bridge-pinned-walk.js";

/**
 * Reading exactly a path, refusing any symlink on the way.
 *
 * A guard that hides paths (`hidden-paths-bridge.ts`) resolves where a path
 * leads and judges that. If the bridge then read the path the ordinary way, a
 * link swapped in between the two steps (by code running in the jail, such as
 * a document converter a bad file has taken over) would carry the read
 * somewhere the guard never judged. So the guard hands the bridge the resolved
 * path it judged, and the bridge reads it with this helper: it descends from
 * the mount root one directory at a time through file descriptors, every open
 * with `O_NOFOLLOW`, so a link anywhere along the path fails the read instead
 * of redirecting it. A file must be regular and have one link.
 *
 * Operations, each taking the mount root and a path relative to it:
 *
 *   read <root> <rel>                      the file's bytes on stdout
 *   read-range <root> <rel> <off> <len>    up to <len> bytes from <off>
 *   stat <root> <rel>                      `kind|size|mtime` as `stat -c "%F|%s|%Y"`
 *                                          prints it, or `missing`
 *   list <root> <rel> <max>                regular files under <rel>, one per
 *                                          line relative to it (raw name bytes),
 *                                          not following links, skipping a
 *                                          top-level `.git` and `node_modules`
 *
 * AS FORGIVING AS THE WALK IT REPLACED (A4 review, round 3). The `find` walk
 * skipped what it could not read and the listing went on; one unreadable
 * directory, a very deep tree or a name that is not UTF-8 must not blind a
 * jailed agent's whole search. So a listing skips a directory it cannot open
 * or read, walks with an explicit stack to `MAX_LIST_DEPTH` (256) levels rather
 * than recursing, writes names as their bytes, and lists nothing for a path
 * that is missing, not a directory or cannot be opened. `stat` answers
 * `missing` for a path through a file as for one that is not there.
 *
 * Also: run as `python3 -I`, so the jail user's environment and user site
 * cannot change what the helper answers; a refusal is one line on stderr,
 * `<Error>: <reason>`, not a traceback; a file is opened `O_NONBLOCK` so a FIFO
 * is refused at once instead of blocking the read until the run is cancelled.
 */
export const SANDBOX_PINNED_READ_PYTHON = [
  SANDBOX_PINNED_WALK_PYTHON,
  "MISSING = (FileNotFoundError, NotADirectoryError)",
  "MAX_LIST_DEPTH = 256",
  "",
  "def open_regular(root_fd, rel_path):",
  "    segments = split_relative(rel_path)",
  "    if not segments:",
  "        raise OSError(errno.EISDIR, 'not a file', rel_path)",
  "    parent_fd = walk_dir(root_fd, '/'.join(segments[:-1]), False)",
  "    try:",
  "        fd = os.open(segments[-1], READ_FLAGS | os.O_NONBLOCK, dir_fd=parent_fd)",
  "    finally:",
  "        os.close(parent_fd)",
  "    info = os.fstat(fd)",
  "    if not stat.S_ISREG(info.st_mode):",
  "        os.close(fd)",
  "        raise OSError(errno.EINVAL, 'not a regular file', rel_path)",
  "    if info.st_nlink > 1:",
  "        os.close(fd)",
  "        raise OSError(errno.EMLINK, 'hardlinked file', rel_path)",
  "    return fd",
  "",
  "def copy_out(fd, remaining):",
  "    out = sys.stdout.buffer",
  "    while remaining is None or remaining > 0:",
  "        size = 65536 if remaining is None else min(65536, remaining)",
  "        chunk = os.read(fd, size)",
  "        if not chunk:",
  "            break",
  "        out.write(chunk)",
  "        if remaining is not None:",
  "            remaining -= len(chunk)",
  "    out.flush()",
  "",
  "def kind_of(mode):",
  "    if stat.S_ISDIR(mode):",
  "        return 'directory'",
  "    if stat.S_ISREG(mode):",
  "        return 'regular file'",
  "    return 'other'",
  "",
  "def list_files(base_fd, limit):",
  "    found = []",
  "    pending = [('', 0)]",
  "    while pending and len(found) < limit:",
  "        rel, depth = pending.pop()",
  "        try:",
  "            dir_fd = walk_dir(base_fd, rel, False)",
  "        except OSError:",
  "            continue",
  "        children = []",
  "        try:",
  "            with os.scandir(dir_fd) as entries:",
  "                for entry in entries:",
  "                    if len(found) >= limit:",
  "                        break",
  "                    try:",
  "                        if entry.is_symlink():",
  "                            continue",
  "                        if entry.is_dir(follow_symlinks=False):",
  "                            if rel == '' and entry.name in ('.git', 'node_modules'):",
  "                                continue",
  "                            if depth < MAX_LIST_DEPTH:",
  "                                children.append((rel + entry.name + '/', depth + 1))",
  "                        elif entry.is_file(follow_symlinks=False):",
  "                            found.append(rel + entry.name)",
  "                    except OSError:",
  "                        continue",
  "        except OSError:",
  "            pass",
  "        finally:",
  "            os.close(dir_fd)",
  "        pending.extend(reversed(children))",
  "    return found",
  "",
  "def run(root_fd):",
  "    if operation == 'read':",
  "        fd = open_regular(root_fd, sys.argv[3])",
  "        try:",
  "            copy_out(fd, None)",
  "        finally:",
  "            os.close(fd)",
  "    elif operation == 'read-range':",
  "        fd = open_regular(root_fd, sys.argv[3])",
  "        try:",
  "            os.lseek(fd, int(sys.argv[4]), os.SEEK_SET)",
  "            copy_out(fd, int(sys.argv[5]))",
  "        finally:",
  "            os.close(fd)",
  "    elif operation == 'stat':",
  "        segments = split_relative(sys.argv[3])",
  "        try:",
  "            if not segments:",
  "                info = os.fstat(root_fd)",
  "            else:",
  "                parent_fd = walk_dir(root_fd, '/'.join(segments[:-1]), False)",
  "                try:",
  "                    info = os.stat(segments[-1], dir_fd=parent_fd, follow_symlinks=False)",
  "                finally:",
  "                    os.close(parent_fd)",
  "        except MISSING:",
  "            sys.stdout.write('missing\\n')",
  "        else:",
  "            sys.stdout.write(kind_of(info.st_mode) + '|' + str(info.st_size) + '|' + str(int(info.st_mtime)) + '\\n')",
  "    elif operation == 'list':",
  "        try:",
  "            base_fd = walk_dir(root_fd, sys.argv[3], False)",
  "        except OSError:",
  "            base_fd = None",
  "        found = []",
  "        if base_fd is not None:",
  "            try:",
  "                found = list_files(base_fd, max(0, int(sys.argv[4])))",
  "            finally:",
  "                os.close(base_fd)",
  "        sys.stdout.buffer.write(b''.join(os.fsencode(name) + b'\\n' for name in found))",
  "        sys.stdout.buffer.flush()",
  "    else:",
  "        raise RuntimeError('unknown sandbox read operation: ' + operation)",
  "",
  "try:",
  "    root_fd = open_dir(sys.argv[2])",
  "    try:",
  "        run(root_fd)",
  "    finally:",
  "        os.close(root_fd)",
  "except OSError as err:",
  "    sys.exit(type(err).__name__ + ': ' + str(err))",
].join("\n");

/** The shell script that runs the helper, its source on fd 3 so stdin stays free. */
export const SANDBOX_PINNED_READ_SCRIPT = [
  "set -eu",
  "python3 -I /dev/fd/3 \"$@\" 3<<'PY'",
  SANDBOX_PINNED_READ_PYTHON,
  "PY",
].join("\n");
