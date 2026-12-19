#!/usr/bin/env bash
# Builds llama.cpp's OpenAI-compatible server for arm64 Android and puts it into the APK's
# native libraries (Android only lets an app run programs from its native library folder).
# llama.cpp is MIT licensed and runs as a separate program.
#
# Three builds, and the app picks the best one this phone can run (LocalModels.java):
#   libllamaserver.so       every arm64 phone from 2018 on (Armv8.2: dot product, FP16)
#   libllamaserver_i8mm.so  phones with the Armv8.6 int8 matrix instructions (i8mm: Snapdragon 8 Gen 1
#                           and newer, Tensor, recent Dimensity): reads prompts much faster
#   libllamaservergpu.so    the i8mm build plus llama.cpp's OpenCL backend for Qualcomm Adreno GPUs.
#                           It uses the phone's own OpenCL driver (/vendor/lib64/libOpenCL.so), so it
#                           only starts on a phone that has one; the app falls back to the others.
# Only the first is required; the other two are skipped (with a warning) if they fail to build.
#
# llama.cpp's own chat web page is left out (YakkBot talks to the server's API only). Building it
# made llama.cpp download the page from Hugging Face, whose newer files no longer pass this
# version's checks, so the whole build failed and releases shipped without the model engine.
#
#   ANDROID_NDK_HOME=... bash scripts/build-llama-server.sh [out-dir]
set -euo pipefail

LLAMA_TAG="${LLAMA_TAG:-b12017}"
OPENCL_TAG="${OPENCL_TAG:-v2024.10.24}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT/app/src/main/jniLibs/arm64-v8a}"
WORK="${LLAMA_WORK:-$ROOT/deps/llama}"
JOBS="$(nproc 2>/dev/null || echo 4)"

: "${ANDROID_NDK_HOME:?set ANDROID_NDK_HOME}"
command -v cmake >/dev/null || { echo "cmake missing" >&2; exit 1; }
TOOLCHAIN="$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake"
STRIP="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip"

mkdir -p "$WORK" "$OUT_DIR"
if [ ! -f "$WORK/src/CMakeLists.txt" ]; then
  rm -rf "$WORK/src"
  git clone --depth 1 --branch "$LLAMA_TAG" https://github.com/ggml-org/llama.cpp.git "$WORK/src"
fi

COMMON=(
  -DCMAKE_TOOLCHAIN_FILE="$TOOLCHAIN"
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-28 -DANDROID_STL=c++_static
  -DCMAKE_BUILD_TYPE=Release
  -DBUILD_SHARED_LIBS=OFF
  -DLLAMA_BUILD_COMMON=ON -DLLAMA_BUILD_TOOLS=ON -DLLAMA_BUILD_SERVER=ON
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF
  -DLLAMA_CURL=OFF -DLLAMA_OPENSSL=OFF
  -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF
  -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_LLAMAFILE=ON
)

# build <name> <output file> <cmake options...>
build() {
  local name="$1" out="$OUT_DIR/$2"; shift 2
  if [ -f "$out" ]; then echo "== $2 already built ($(du -h "$out" | cut -f1))"; return 0; fi
  cmake -S "$WORK/src" -B "$WORK/build-$name" "${COMMON[@]}" "$@" || return 1
  cmake --build "$WORK/build-$name" --target llama-server -j"$JOBS" || return 1
  local bin
  bin="$(find "$WORK/build-$name" -type f -name llama-server -perm -u+x | head -1)"
  [ -n "$bin" ] || { echo "llama-server ($name) not produced" >&2; return 1; }
  "$STRIP" -o "$out" "$bin"
  echo "== llama-server ($name) -> $out ($(du -h "$out" | cut -f1))"
}

# OpenCL headers and the Khronos ICD loader, only to link against: on the phone the vendor's own
# libOpenCL.so is used (the app puts /vendor/lib64 on the library path), so none is shipped.
opencl_sdk() {
  local sdk="$WORK/opencl"
  [ -f "$sdk/lib/libOpenCL.so" ] && return 0
  rm -rf "$WORK/opencl-src" && mkdir -p "$WORK/opencl-src" "$sdk/include" "$sdk/lib"
  git clone --depth 1 --branch "$OPENCL_TAG" https://github.com/KhronosGroup/OpenCL-Headers.git "$WORK/opencl-src/headers" || return 1
  git clone --depth 1 --branch "$OPENCL_TAG" https://github.com/KhronosGroup/OpenCL-ICD-Loader.git "$WORK/opencl-src/loader" || return 1
  cp -r "$WORK/opencl-src/headers/CL" "$sdk/include/"
  # Plain "libOpenCL.so" as its name (no .so.1), which is what Android phones have in /vendor/lib64.
  sed -i 's/set_target_properties (OpenCL PROPERTIES VERSION 1\\.0\\.0 SOVERSION "1")//' "$WORK/opencl-src/loader/CMakeLists.txt"
  cmake -S "$WORK/opencl-src/loader" -B "$WORK/opencl-src/build" \
    -DCMAKE_TOOLCHAIN_FILE="$TOOLCHAIN" -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=24 -DANDROID_STL=c++_shared \
    -DCMAKE_BUILD_TYPE=Release -DOPENCL_ICD_LOADER_HEADERS_DIR="$sdk/include" -DBUILD_TESTING=OFF || return 1
  cmake --build "$WORK/opencl-src/build" -j"$JOBS" || return 1
  local lib
  lib="$(find "$WORK/opencl-src/build" -name 'libOpenCL.so*' -type f | head -1)"
  [ -n "$lib" ] && cp "$lib" "$sdk/lib/libOpenCL.so"
}

build base libllamaserver.so -DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16

build i8mm libllamaserver_i8mm.so -DGGML_CPU_ARM_ARCH=armv8.6-a+dotprod+fp16+i8mm \
  || echo "::warning::the i8mm model engine did not build; phones use the standard one"

if opencl_sdk; then
  build gpu libllamaservergpu.so -DGGML_CPU_ARM_ARCH=armv8.6-a+dotprod+fp16+i8mm \
    -DGGML_OPENCL=ON -DGGML_OPENCL_EMBED_KERNELS=ON -DGGML_OPENCL_USE_ADRENO_KERNELS=ON \
    -DOpenCL_INCLUDE_DIR="$WORK/opencl/include" -DOpenCL_LIBRARY="$WORK/opencl/lib/libOpenCL.so" \
    || echo "::warning::the GPU model engine did not build; phones use the processor"
  # It must look for the phone's libOpenCL.so by that exact name, or it can never start.
  READELF="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf"
  if [ -f "$OUT_DIR/libllamaservergpu.so" ] && ! "$READELF" -d "$OUT_DIR/libllamaservergpu.so" | grep -q 'NEEDED.*\[libOpenCL\.so\]'; then
    echo "::warning::the GPU model engine links the wrong OpenCL library name; left out"
    "$READELF" -d "$OUT_DIR/libllamaservergpu.so" | grep NEEDED || true
    rm -f "$OUT_DIR/libllamaservergpu.so"
  fi
else
  echo "::warning::OpenCL SDK not available; no GPU model engine in this build"
fi

ls -la "$OUT_DIR"/libllamaserver*.so
