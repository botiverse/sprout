cmake_minimum_required(VERSION 3.22)
project(sprout_quickjs_native C)

set(CMAKE_C_STANDARD 99)
set(CMAKE_C_STANDARD_REQUIRED ON)

option(SPROUT_WITH_QUICKJS_NG "Build with vendored QuickJS-ng C interpreter (zero JIT)" OFF)

set(SPROUT_QJS_SOURCES
    src/sprout_qjs_core.c
)

if(ANDROID)
    list(APPEND SPROUT_QJS_SOURCES jni/sprout_qjs_jni.c)
    add_library(sprout_qjs SHARED ${SPROUT_QJS_SOURCES})
    # Android 15+ Google Play mandatory 16 KiB ELF page alignment
    target_link_options(sprout_qjs PRIVATE "-Wl,-z,max-page-size=16384")
else()
    add_library(sprout_qjs STATIC ${SPROUT_QJS_SOURCES})
endif()

target_include_directories(sprout_qjs PUBLIC include)
target_compile_options(sprout_qjs PRIVATE -Wall -Wextra -Werror)

if(SPROUT_WITH_QUICKJS_NG AND EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/vendor/quickjs-ng/CMakeLists.txt")
    add_subdirectory(vendor/quickjs-ng EXCLUDE_FROM_ALL)
    target_compile_definitions(sprout_qjs PRIVATE SPROUT_HAVE_QUICKJS_NG=1)
    target_link_libraries(sprout_qjs PRIVATE qjs)
endif()

if(NOT ANDROID)
    enable_testing()
    add_executable(test_sprout_qjs tests/test_sprout_qjs.c)
    target_link_libraries(test_sprout_qjs PRIVATE sprout_qjs)
    add_test(NAME sprout_qjs_unit COMMAND test_sprout_qjs)
endif()
