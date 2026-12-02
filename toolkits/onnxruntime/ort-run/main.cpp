// SPDX-License-Identifier: MIT
// ort-run: runs an ONNX model on one float32 input with ONNX Runtime, for
// Offlane's tools.
//
//   ort-run <model.onnx> <input.f32> <shape, as 1x3x1024x1024> <output.f32>
//
// Reads the input as little-endian float32 values in that shape, runs the
// model on the CPU, writes its first output the same way, and prints that
// output's shape as JSON ({"shape":[...]}) on stdout. On a problem it says
// what on stderr and exits with 1. It never touches the network.
#include <onnxruntime_cxx_api.h>

#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace {

int fail(const std::string &message) {
  std::cerr << "ort-run: " << message << "\n";
  return 1;
}

bool parseShape(const std::string &text, std::vector<int64_t> &shape, int64_t &count) {
  std::stringstream parts(text);
  std::string part;
  count = 1;
  while (std::getline(parts, part, 'x')) {
    if (part.empty() || part.find_first_not_of("0123456789") != std::string::npos) return false;
    const int64_t size = std::stoll(part);
    if (size <= 0 || size > (int64_t{1} << 31)) return false;
    shape.push_back(size);
    count *= size;
    if (count > (int64_t{1} << 31)) return false;
  }
  return !shape.empty();
}

}  // namespace

int main(int argc, char **argv) {
  if (argc != 5) {
    return fail("usage: ort-run <model.onnx> <input.f32> <shape> <output.f32>");
  }
  std::vector<int64_t> shape;
  int64_t count = 0;
  if (!parseShape(argv[3], shape, count)) return fail("the shape isn't like 1x3x1024x1024");

  std::ifstream in(argv[2], std::ios::binary);
  if (!in) return fail("the input can't be read");
  std::vector<float> input(static_cast<size_t>(count));
  in.read(reinterpret_cast<char *>(input.data()), count * static_cast<int64_t>(sizeof(float)));
  if (in.gcount() != count * static_cast<int64_t>(sizeof(float)) || in.peek() != EOF) {
    return fail("the input's size doesn't match its shape");
  }

  try {
    Ort::Env env(ORT_LOGGING_LEVEL_WARNING, "ort-run");
    Ort::SessionOptions options;
    options.SetGraphOptimizationLevel(GraphOptimizationLevel::ORT_ENABLE_ALL);
    Ort::Session session(env, argv[1], options);
    if (session.GetInputCount() != 1 || session.GetOutputCount() < 1) {
      return fail("the model must take one input");
    }
    Ort::AllocatorWithDefaultOptions allocator;
    auto inputName = session.GetInputNameAllocated(0, allocator);
    auto outputName = session.GetOutputNameAllocated(0, allocator);
    const char *inputNames[] = {inputName.get()};
    const char *outputNames[] = {outputName.get()};

    auto memory = Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault);
    auto tensor = Ort::Value::CreateTensor<float>(memory, input.data(), input.size(), shape.data(),
                                                  shape.size());
    auto outputs = session.Run(Ort::RunOptions{nullptr}, inputNames, &tensor, 1, outputNames, 1);

    auto info = outputs[0].GetTensorTypeAndShapeInfo();
    if (info.GetElementType() != ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT) {
      return fail("the model's first output isn't float32");
    }
    const auto outShape = info.GetShape();
    const size_t outCount = info.GetElementCount();
    std::ofstream out(argv[4], std::ios::binary | std::ios::trunc);
    out.write(reinterpret_cast<const char *>(outputs[0].GetTensorData<float>()),
              static_cast<std::streamsize>(outCount * sizeof(float)));
    out.close();
    if (!out) return fail("the output can't be written");

    std::cout << "{\"shape\":[";
    for (size_t i = 0; i < outShape.size(); i++) std::cout << (i ? "," : "") << outShape[i];
    std::cout << "]}\n";
    return 0;
  } catch (const Ort::Exception &error) {
    return fail(error.what());
  }
}
