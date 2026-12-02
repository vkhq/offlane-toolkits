# SPDX-License-Identifier: MIT
# ort-run, against the ONNX Runtime library built beside it.
cmake_minimum_required(VERSION 3.20)
project(ort_run CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_executable(ort-run main.cpp)
target_include_directories(ort-run PRIVATE "${ORT_INCLUDE}")
target_link_libraries(ort-run PRIVATE "${ORT_LIBRARY}")
# The library sits in ../lib beside bin/.
set_target_properties(ort-run PROPERTIES BUILD_RPATH "@executable_path/../lib"
                                         INSTALL_RPATH "@executable_path/../lib")
