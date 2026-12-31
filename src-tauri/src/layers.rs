//! The parts of the app that work on Windows, compiled without the rest, which does not yet.
//! `layers/Cargo.toml` builds this file. The app itself does not use it.
#![allow(dead_code)]

mod child;
mod fault;
mod git_binary;
mod held_folder;
mod record_file;
mod setup;
mod single;
mod tools;
