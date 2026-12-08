cmake_minimum_required(VERSION 3.20)
project(EffeTuneIOSOpenHome LANGUAGES C CXX)
get_filename_component(EFFETUNE_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)
add_subdirectory("${EFFETUNE_ROOT}/android/app/src/main/cpp/openhome" openhome)
