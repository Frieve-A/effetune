# VST 3 host executable, the vendored SDK subset, and the test plug-ins.
# The SDK files are unmodified upstream copies, so their build settings live here.
set(vst3sdk_root "${CMAKE_CURRENT_SOURCE_DIR}/../vendor/vst3sdk")
if(APPLE)
  enable_language(OBJCXX)
endif()

# Third-party code is built quietly instead of under the project warning policy.
if(MSVC)
  set(vst3sdk_quiet /w)
else()
  set(vst3sdk_quiet -w)
endif()
function(add_vst3sdk_library name)
  list(TRANSFORM ARGN PREPEND "${vst3sdk_root}/")
  add_library(${name} STATIC ${ARGN})
  set_target_properties(${name} PROPERTIES POSITION_INDEPENDENT_CODE ON)
  target_compile_options(${name} PRIVATE ${vst3sdk_quiet})
endfunction()

if(WIN32)
  set(vst3sdk_os win32)
  set(vst3sdk_entry public.sdk/source/main/dllmain.cpp)
elseif(APPLE)
  set(vst3sdk_os mac)
  set(vst3sdk_entry public.sdk/source/main/macmain.cpp)
else()
  set(vst3sdk_os linux)
  set(vst3sdk_entry public.sdk/source/main/linuxmain.cpp)
endif()
if(APPLE)
  set(vst3sdk_os_ext mm)
else()
  set(vst3sdk_os_ext cpp)
endif()

add_vst3sdk_library(vst3sdk_base
  base/source/baseiids.cpp base/source/fbuffer.cpp base/source/fdebug.cpp base/source/fobject.cpp
  base/source/fstring.cpp base/source/timer.cpp base/source/updatehandler.cpp
  base/thread/source/flock.cpp
  pluginterfaces/base/conststringtable.cpp pluginterfaces/base/coreiids.cpp
  pluginterfaces/base/funknown.cpp pluginterfaces/base/ustring.cpp
  public.sdk/source/common/commoniids.cpp public.sdk/source/common/commonstringconvert.cpp
  public.sdk/source/common/memorystream.cpp
  public.sdk/source/common/threadchecker_${vst3sdk_os}.${vst3sdk_os_ext}
  public.sdk/source/vst/vstinitiids.cpp public.sdk/source/vst/utility/stringconvert.cpp)
target_include_directories(vst3sdk_base SYSTEM PUBLIC "${vst3sdk_root}")
# RELEASE selects the SDK's non-debug paths in every configuration, so no build stops on SDK
# assertions or prints SDK debug output.
target_compile_definitions(vst3sdk_base PUBLIC RELEASE=1)
if(WIN32)
  target_link_libraries(vst3sdk_base PUBLIC ole32 shell32)
elseif(APPLE)
  target_link_libraries(vst3sdk_base PUBLIC "-framework CoreFoundation" "-framework Foundation")
else()
  target_link_libraries(vst3sdk_base PUBLIC Threads::Threads ${CMAKE_DL_LIBS})
endif()

add_vst3sdk_library(vst3sdk_hosting
  public.sdk/source/vst/hosting/connectionproxy.cpp public.sdk/source/vst/hosting/eventlist.cpp
  public.sdk/source/vst/hosting/hostclasses.cpp public.sdk/source/vst/hosting/module.cpp
  public.sdk/source/vst/hosting/module_${vst3sdk_os}.${vst3sdk_os_ext}
  public.sdk/source/vst/hosting/parameterchanges.cpp
  public.sdk/source/vst/hosting/pluginterfacesupport.cpp
  public.sdk/source/vst/hosting/plugprovider.cpp public.sdk/source/vst/hosting/processdata.cpp
  public.sdk/source/vst/moduleinfo/moduleinfoparser.cpp public.sdk/source/vst/vstpresetfile.cpp)
target_link_libraries(vst3sdk_hosting PUBLIC vst3sdk_base)
if(APPLE)
  target_compile_options(vst3sdk_hosting PRIVATE $<$<COMPILE_LANGUAGE:OBJCXX>:-fobjc-arc>)
endif()

add_executable(effetune_plugin_host main.cpp vst3/scan.cpp node.cpp vst3/backend.cpp vst3/midi.cpp vst3/state.cpp vst3/editor.cpp)
target_compile_options(effetune_plugin_host PRIVATE ${audio_engine_warnings})
set_target_properties(effetune_plugin_host PROPERTIES OUTPUT_NAME "effetune-plugin-host")
target_link_libraries(effetune_plugin_host PRIVATE vst3sdk_hosting audio_engine_protocol)
# The shared-memory transport carries effetune::HostTransport flags (header only).
target_include_directories(effetune_plugin_host PRIVATE "${dsp_root}/include" "${CMAKE_CURRENT_SOURCE_DIR}")
if(WIN32)
  target_sources(effetune_plugin_host PRIVATE editor_win.cpp host.manifest host.rc)
  # host.rc takes the app's own window icon.
  set_property(SOURCE host.rc APPEND PROPERTY INCLUDE_DIRECTORIES
               "${CMAKE_CURRENT_SOURCE_DIR}/../../../images")
  target_link_libraries(effetune_plugin_host PRIVATE user32 dwmapi avrt)
elseif(APPLE)
  target_sources(effetune_plugin_host PRIVATE editor_mac.mm au/backend.mm)
  set_source_files_properties(au/backend.mm PROPERTIES COMPILE_OPTIONS "-fobjc-arc")
  target_link_libraries(effetune_plugin_host PRIVATE "-framework Cocoa" "-framework AudioToolbox" "-framework CoreAudioKit")
else()
  # libX11 is loaded at run time (S-35.2), so the host links no X11 library.
  target_sources(effetune_plugin_host PRIVATE editor_linux.cpp)
endif()

if(NOT ET_AUDIO_ENGINE_BUILD_TESTS)
  return()
endif()

add_vst3sdk_library(vst3sdk_plugin
  public.sdk/source/common/pluginview.cpp public.sdk/source/main/moduleinit.cpp
  public.sdk/source/main/pluginfactory.cpp public.sdk/source/vst/vstaudioeffect.cpp
  public.sdk/source/vst/vstbus.cpp public.sdk/source/vst/vstcomponent.cpp
  public.sdk/source/vst/vstcomponentbase.cpp public.sdk/source/vst/vsteditcontroller.cpp
  public.sdk/source/vst/vstparameters.cpp)
target_link_libraries(vst3sdk_plugin PUBLIC vst3sdk_base)

# Test plug-ins are written as VST 3 bundles under the test output directory.
if(CMAKE_RUNTIME_OUTPUT_DIRECTORY)
  set(vst3_test_plugin_root "${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/vst3-test-plugins")
else()
  set(vst3_test_plugin_root "${CMAKE_CURRENT_BINARY_DIR}/vst3-test-plugins")
endif()
set_source_files_properties("${vst3sdk_root}/${vst3sdk_entry}" PROPERTIES COMPILE_OPTIONS ${vst3sdk_quiet})
set(vst3_test_plugins)
foreach(plugin gain latency instrument fault)
  set(target vst3_test_${plugin})
  set(bundle_name "effetune-test-${plugin}")
  add_library(${target} MODULE tests/${plugin}.cpp "${vst3sdk_root}/${vst3sdk_entry}")
  target_compile_options(${target} PRIVATE ${audio_engine_warnings})
  target_link_libraries(${target} PRIVATE vst3sdk_plugin)
  if(APPLE)
    set_target_properties(${target} PROPERTIES BUNDLE TRUE BUNDLE_EXTENSION vst3
                          OUTPUT_NAME "${bundle_name}"
                          LIBRARY_OUTPUT_DIRECTORY "${vst3_test_plugin_root}")
  else()
    if(WIN32)
      set(contents "x86_64-win")
      set(suffix ".vst3")
    else()
      set(contents "${CMAKE_SYSTEM_PROCESSOR}-linux")
      set(suffix ".so")
    endif()
    set_target_properties(${target} PROPERTIES PREFIX "" SUFFIX "${suffix}"
                          OUTPUT_NAME "${bundle_name}"
                          LIBRARY_OUTPUT_DIRECTORY
                          "${vst3_test_plugin_root}/${bundle_name}.vst3/Contents/${contents}")
  endif()
  list(APPEND vst3_test_plugins ${target})
endforeach()

add_executable(vst3_host_tests ../tests/vst3_host_tests.cpp)
target_compile_options(vst3_host_tests PRIVATE ${audio_engine_warnings})
set_target_properties(vst3_host_tests PROPERTIES OUTPUT_NAME "vst3-host-tests")
target_link_libraries(vst3_host_tests PRIVATE vst3sdk_hosting)
add_dependencies(vst3_host_tests ${vst3_test_plugins})
add_test(NAME vst3_host_tests COMMAND vst3_host_tests "${vst3_test_plugin_root}")

if(APPLE)
  add_library(au_test_plugins MODULE tests/au/component.mm)
  target_compile_options(au_test_plugins PRIVATE ${audio_engine_warnings} -fobjc-arc)
  target_link_libraries(au_test_plugins PRIVATE "-framework Foundation" "-framework AudioToolbox")
  if(CMAKE_RUNTIME_OUTPUT_DIRECTORY)
    set(au_test_root "${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/au-test-plugins")
  else()
    set(au_test_root "${CMAKE_CURRENT_BINARY_DIR}/au-test-plugins")
  endif()
  set_target_properties(au_test_plugins PROPERTIES BUNDLE TRUE BUNDLE_EXTENSION component
                        OUTPUT_NAME "effetune-test" LIBRARY_OUTPUT_DIRECTORY "${au_test_root}"
                        MACOSX_BUNDLE_INFO_PLIST "${CMAKE_CURRENT_SOURCE_DIR}/tests/au/Info.plist.in")
endif()

# The engine side of the node connection, run against the real host executable.
add_executable(vst3_process_tests ../tests/vst3_process_tests.cpp ../app/plugin_process.cpp)
target_compile_options(vst3_process_tests PRIVATE ${audio_engine_warnings})
target_include_directories(vst3_process_tests PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/..")
set_target_properties(vst3_process_tests PROPERTIES OUTPUT_NAME "vst3-process-tests")
target_link_libraries(vst3_process_tests PRIVATE audio_engine_protocol Threads::Threads)
add_dependencies(vst3_process_tests effetune_plugin_host ${vst3_test_plugins})
add_test(NAME vst3_process_tests COMMAND vst3_process_tests $<TARGET_FILE:effetune_plugin_host>
         "${vst3_test_plugin_root}" "${CMAKE_CURRENT_BINARY_DIR}")

# The proxy kernel in a session, against the real host.
if(TARGET vst3_proxy_tests)
  add_test(NAME vst3_proxy_host_tests COMMAND vst3_proxy_tests $<TARGET_FILE:effetune_plugin_host>
           "${vst3_test_plugin_root}")
endif()
