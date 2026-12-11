fn main() {
    println!("cargo:rerun-if-changed=../../frontend/dist/index.html");
}
