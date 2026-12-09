use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const VSCOPE_C: &str = include_str!("../reference/vscope.c");
const VSCOPE_H: &str = include_str!("../reference/vscope.h");
const GUIDE_MD: &str = include_str!("../reference/guide.md");

const FILES: &[(&str, &str)] = &[
    ("vscope.c", VSCOPE_C),
    ("vscope.h", VSCOPE_H),
    ("guide.md", GUIDE_MD),
];

pub fn write_device_setup(base_dir: &Path, force: bool) -> io::Result<PathBuf> {
    let directory = base_dir.join("vscope");
    fs::create_dir_all(&directory)?;

    if !force {
        for &(name, _) in FILES {
            let destination = directory.join(name);
            if destination.exists() {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!(
                        "{} already exists. Re-run with --force to overwrite.",
                        destination.display()
                    ),
                ));
            }
        }
    }

    for &(name, contents) in FILES {
        fs::write(directory.join(name), contents)?;
    }

    Ok(directory)
}
