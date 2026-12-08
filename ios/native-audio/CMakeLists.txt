cmake_minimum_required(VERSION 3.24)
project(EffeTuneIOSEngine LANGUAGES C CXX OBJCXX)
get_filename_component(root "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_OBJCXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_OBJCXX_STANDARD_REQUIRED ON)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(ET_SIMD ON CACHE BOOL "" FORCE)
set(ET_AUDIO_ENGINE_HOST_ONLY ON)
add_compile_options("$<$<CONFIG:Debug>:-O2>")
set(engine "${root}/native/audio-engine")
add_subdirectory("${engine}" audio-engine)
add_library(effetune_ios_engine STATIC RemoteIO.mm MobileAudioUnit.mm "${engine}/app/plugin_control.cpp" "${engine}/app/plugin_proxy.cpp" "${engine}/app/sidecar.cpp"
  "${engine}/app/frame.cpp" "${engine}/app/device_host.cpp" "${engine}/app/sampler_control.cpp"
  "${engine}/app/output_control.cpp" "${engine}/app/midi_control.cpp" "${engine}/app/network_reports.cpp"
  "${engine}/app/power_control.cpp" "${engine}/app/process_tap_control.cpp" "${engine}/app/measurement_control.cpp"
  "${engine}/app/instrument_control.cpp" "${engine}/app/convolver_pool.cpp" "${engine}/device/null/realtime_null.cpp")
target_compile_options(effetune_ios_engine PRIVATE "$<$<COMPILE_LANGUAGE:OBJCXX>:-fobjc-arc>")
target_compile_definitions(effetune_ios_engine PRIVATE ET_AUDIO_ENGINE_EMBEDDED=1)
target_include_directories(effetune_ios_engine PRIVATE . "${engine}/app" "${root}/dsp/plugins" "${root}/native/openhome-sidecar/src")
target_link_libraries(effetune_ios_engine PRIVATE audio_engine_host)
