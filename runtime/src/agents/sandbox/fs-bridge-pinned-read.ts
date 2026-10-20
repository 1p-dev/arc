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
 *                                          line relative to it, not following
 *                                          links, skipping a top-level `.git`
 *                                          and `node_modules` as the `find` walk does
 */
export const SANDBOX_PINNED_READ_PYTHON = [
  SANDBOX_PINNED_WALK_PYTHON,
  "def open_regular(root_fd, rel_path):",
  "    segments = split_relative(rel_path)",
  "    if not segments:",
  "        raise OSError(errno.EISDIR, 'not a file', rel_path)",
  "    parent_fd = walk_dir(root_fd, '/'.join(segments[:-1]), False)",
  "    try:",
  "        fd = os.open(segments[-1], READ_FLAGS, dir_fd=parent_fd)",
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
  "def list_files(dir_fd, prefix, found, limit):",
  "    with os.scandir(dir_fd) as entries:",
  "        for entry in entries:",
  "            if len(found) >= limit:",
  "                return",
  "            if entry.is_symlink():",
  "                continue",
  "            if entry.is_dir(follow_symlinks=False):",
  "                if prefix == '' and entry.name in ('.git', 'node_modules'):",
  "                    continue",
  "                child_fd = open_dir(entry.name, dir_fd=dir_fd)",
  "                try:",
  "                    list_files(child_fd, prefix + entry.name + '/', found, limit)",
  "                finally:",
  "                    os.close(child_fd)",
  "            elif entry.is_file(follow_symlinks=False):",
  "                found.append(prefix + entry.name)",
  "",
  "root_fd = open_dir(sys.argv[2])",
  "try:",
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
  "        except FileNotFoundError:",
  "            sys.stdout.write('missing\\n')",
  "        else:",
  "            sys.stdout.write(kind_of(info.st_mode) + '|' + str(info.st_size) + '|' + str(int(info.st_mtime)) + '\\n')",
  "    elif operation == 'list':",
  "        found = []",
  "        try:",
  "            dir_fd = walk_dir(root_fd, sys.argv[3], False)",
  "        except FileNotFoundError:",
  "            dir_fd = None",
  "        if dir_fd is not None:",
  "            try:",
  "                list_files(dir_fd, '', found, max(0, int(sys.argv[4])))",
  "            finally:",
  "                os.close(dir_fd)",
  "        sys.stdout.write(''.join(name + '\\n' for name in found))",
  "    else:",
  "        raise RuntimeError('unknown sandbox read operation: ' + operation)",
  "finally:",
  "    os.close(root_fd)",
].join("\n");

/** The shell script that runs the helper, its source on fd 3 so stdin stays free. */
export const SANDBOX_PINNED_READ_SCRIPT = [
  "set -eu",
  "python3 /dev/fd/3 \"$@\" 3<<'PY'",
  SANDBOX_PINNED_READ_PYTHON,
  "PY",
].join("\n");
