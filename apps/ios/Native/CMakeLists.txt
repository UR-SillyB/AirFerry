cmake_minimum_required(VERSION 3.22)
project(airferry_zxing_ios LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_compile_definitions(NDEBUG)

set(AIRFERRY_ZXING_CORE_DIR "${CMAKE_CURRENT_LIST_DIR}/../../../core/zxing-decoder")
include("${AIRFERRY_ZXING_CORE_DIR}/zxing-source.cmake")
airferry_add_zxing()

add_library(airferry_zxing STATIC
    "${AIRFERRY_ZXING_CORE_DIR}/zxing_capi.cpp"
    "${AIRFERRY_ZXING_CORE_DIR}/airferry_zxing_core.cpp"
)
target_include_directories(airferry_zxing PRIVATE "${AIRFERRY_ZXING_CORE_DIR}")
target_link_libraries(airferry_zxing PRIVATE ZXing::ZXing)
target_compile_options(airferry_zxing PRIVATE -O3 -fexceptions)
