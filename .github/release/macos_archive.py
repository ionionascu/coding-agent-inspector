"""Create and check a macOS release tarball without recording the builder's account."""

from pathlib import Path
import shutil
import sys
import tarfile


def make_archive(folder, base_name):
    archive = shutil.make_archive(str(base_name), "gztar", folder.parent, folder.name,
                                  owner="root", group="wheel")
    with tarfile.open(archive) as tar:
        for entry in tar:
            if (entry.uid, entry.gid, entry.uname, entry.gname) != (0, 0, "root", "wheel"):
                raise ValueError(f"Unexpected ownership in macOS archive: {entry.name}")
    return archive


if __name__ == "__main__":
    make_archive(Path(sys.argv[1]), Path(sys.argv[2]))
