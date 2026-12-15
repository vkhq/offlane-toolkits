# SPDX-License-Identifier: MIT
# office-convert, the launcher of the documents toolkit: a small program of
# its own that confines itself and runs the converter with the Java runtime
# beside it. It links nothing but macOS's own C library.
cmake_minimum_required(VERSION 3.20)
project(office-convert LANGUAGES C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS ON)

add_executable(office-convert main.c)
target_compile_options(office-convert PRIVATE -Wall -Wextra -Werror)
