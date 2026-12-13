# SPDX-License-Identifier: MIT
# offlane-raw and the LibRaw in it: -DLIBRAW=<LibRaw's source>, with
# libjpeg-turbo's headers and library given by JPEG_INCLUDE_DIR and
# JPEG_LIBRARY. -DFUZZ=ON builds the fuzzer instead, with Clang's sanitizers.
cmake_minimum_required(VERSION 3.20)
project(offlane-raw LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
option(FUZZ "Build the fuzzer" OFF)

find_package(ZLIB REQUIRED)
find_package(JPEG REQUIRED)

# Every source but the *_ph.cpp placeholders, as LibRaw's own Makefile lists.
file(GLOB_RECURSE sources CONFIGURE_DEPENDS ${LIBRAW}/src/*.cpp)
list(FILTER sources EXCLUDE REGEX "_ph\\.cpp$")
add_library(raw STATIC ${sources})
target_include_directories(raw PUBLIC ${LIBRAW})
# JPEG for lossy DNGs, zlib for deflated ones. No threads of its own, no
# colour management, and none of the extra decoders or demosaic packs.
target_compile_definitions(raw PRIVATE USE_JPEG USE_JPEG8 USE_ZLIB NO_JASPER NO_LCMS)
target_compile_options(raw PRIVATE -w)
target_link_libraries(raw PUBLIC JPEG::JPEG ZLIB::ZLIB)

add_executable(offlane-raw main.cpp)
target_compile_options(offlane-raw PRIVATE -Wall -Wextra)
if(NOT FUZZ)
  # The fuzzer leaves out what it doesn't call, which is then unused.
  target_compile_options(offlane-raw PRIVATE -Werror)
endif()
target_link_libraries(offlane-raw PRIVATE raw)

if(FUZZ)
  target_compile_definitions(offlane-raw PRIVATE OFFLANE_RAW_FUZZ)
  target_compile_options(raw PUBLIC -g -fno-omit-frame-pointer -fsanitize=address,undefined,fuzzer-no-link
                                    -fno-sanitize-recover=undefined -fno-sanitize=${FUZZ_ALLOW})
  target_link_options(offlane-raw PRIVATE -fsanitize=address,undefined,fuzzer)
endif()
