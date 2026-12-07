cmake_minimum_required(VERSION 3.16)

# ---------------------------------------------------------------------------
# Rogue Fable III -> PS Vita native runtime + unmodified game JS on QuickJS-ng
#   Vita:    cmake -S port -B build-vita -DCMAKE_TOOLCHAIN_FILE=$VITASDK/share/vita.toolchain.cmake
#   Desktop: cmake -S port -B build-desktop -DRF3_DESKTOP=ON
# ---------------------------------------------------------------------------
set(RF3_PROJECT_ROOT ${CMAKE_CURRENT_SOURCE_DIR})
set(RF3_GAME_ASSETS ${CMAKE_CURRENT_SOURCE_DIR}/../src/assets)

# Read semantic version (e.g. 1.0.0) from root VERSION file and derive PS Vita
# param.sfo 5-char APP_VER ("XX.YY", e.g. "01.00") required by vita-mksfoex.
set(RF3_VERSION_FILE "${CMAKE_CURRENT_SOURCE_DIR}/../VERSION")
if(EXISTS "${RF3_VERSION_FILE}")
  file(STRINGS "${RF3_VERSION_FILE}" _rf3_ver_lines LIMIT_COUNT 1)
  list(GET _rf3_ver_lines 0 RF3_RELEASE_VERSION)
  string(STRIP "${RF3_RELEASE_VERSION}" RF3_RELEASE_VERSION)
  string(REGEX REPLACE "^[vV]" "" RF3_RELEASE_VERSION "${RF3_RELEASE_VERSION}")
else()
  set(RF3_RELEASE_VERSION "1.0.0")
endif()
if(RF3_RELEASE_VERSION MATCHES "^([0-9]+)\\.([0-9]+)")
  math(EXPR _rf3_vmaj "${CMAKE_MATCH_1}")
  math(EXPR _rf3_vmin "${CMAKE_MATCH_2}")
  if(_rf3_vmaj GREATER 99)
    set(_rf3_vmaj 99)
  endif()
  if(_rf3_vmin GREATER 99)
    set(_rf3_vmin 99)
  endif()
  if(_rf3_vmaj LESS 10)
    set(_rf3_vmaj_s "0${_rf3_vmaj}")
  else()
    set(_rf3_vmaj_s "${_rf3_vmaj}")
  endif()
  if(_rf3_vmin LESS 10)
    set(_rf3_vmin_s "0${_rf3_vmin}")
  else()
    set(_rf3_vmin_s "${_rf3_vmin}")
  endif()
  set(RF3_VITA_SFO_VERSION "${_rf3_vmaj_s}.${_rf3_vmin_s}")
else()
  set(RF3_VITA_SFO_VERSION "01.00")
endif()

if(NOT RF3_DESKTOP AND NOT DEFINED CMAKE_TOOLCHAIN_FILE AND DEFINED ENV{VITASDK})
  set(CMAKE_TOOLCHAIN_FILE "$ENV{VITASDK}/share/vita.toolchain.cmake" CACHE PATH "toolchain file")
endif()

project(roguefable3 C)

if(NOT RF3_DESKTOP AND CMAKE_SYSTEM_PROCESSOR STREQUAL "armv7-a")
  set(RF3_IS_VITA TRUE)
endif()

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS ON)

find_package(Python3 COMPONENTS Interpreter REQUIRED)
set(PY ${Python3_EXECUTABLE})

# --- Embedded JS headers ---------------------------------------------------
set(RF3_JS_INCLUDES
  ${RF3_PROJECT_ROOT}/app/js_includes.h
  ${RF3_PROJECT_ROOT}/app/game_scripts.h)
add_custom_command(
  OUTPUT ${RF3_JS_INCLUDES}
  COMMAND ${PY} ${RF3_PROJECT_ROOT}/scripts/embed_js.py
  COMMAND ${PY} ${RF3_PROJECT_ROOT}/scripts/embed_game_scripts.py
  DEPENDS ${RF3_PROJECT_ROOT}/scripts/embed_js.py
          ${RF3_PROJECT_ROOT}/scripts/embed_game_scripts.py
          ${RF3_PROJECT_ROOT}/runtime/js/prelude.js
          ${RF3_PROJECT_ROOT}/runtime/js/zh83_catalog.js
          ${RF3_PROJECT_ROOT}/runtime/js/zh83_messages.js
          ${RF3_PROJECT_ROOT}/runtime/js/phaser.js
  COMMENT "Embedding JS sources"
  VERBATIM)

# --- QuickJS-ng static core (MIT) ------------------------------------------
set(QUICKJS_SOURCE ${RF3_PROJECT_ROOT}/third_party/quickjs-ng)
if(NOT EXISTS ${QUICKJS_SOURCE}/quickjs.c)
  message(FATAL_ERROR "third_party/quickjs-ng missing")
endif()

add_library(qjs STATIC
  ${QUICKJS_SOURCE}/dtoa.c
  ${QUICKJS_SOURCE}/libregexp.c
  ${QUICKJS_SOURCE}/libunicode.c
  ${QUICKJS_SOURCE}/quickjs.c)
target_include_directories(qjs PUBLIC ${QUICKJS_SOURCE})
target_compile_definitions(qjs PRIVATE _GNU_SOURCE QUICKJS_NG_BUILD)
target_compile_options(qjs PRIVATE
  -O3
  -funsigned-char
  -Wno-sign-compare
  -Wno-implicit-fallthrough
  -Wno-unused-parameter
  -Wno-unused-but-set-variable
  -Wno-missing-field-initializers)
if(RF3_IS_VITA)
  target_compile_definitions(qjs PRIVATE NDEBUG)
  target_link_libraries(qjs PUBLIC m -pthread)
else()
  target_link_libraries(qjs PUBLIC m -pthread)
endif()

# --- Rogue Fable III native application ------------------------------------
# Retained coordinates reproduce ECMAScript double operations before ToInt32.
set_source_files_properties(
  runtime/rf3_retained.c
  runtime/rf3_floor.c
  runtime/rf3_walk.c
  runtime/rf3_search.c
  runtime/rf3_world.c
  runtime/render_vita2d.c
  PROPERTIES COMPILE_OPTIONS "-fno-fast-math;-ffp-contract=off")

set(RF3_GAME_SRC
  runtime/rf3_profile.c
  runtime/rf3_retained.c
  runtime/rf3_floor.c
  runtime/rf3_walk.c
  runtime/rf3_search.c
  runtime/rf3_world.c
  runtime/rf3_font.c
  app/game_main.c)

set(RF3_ASSETS ${CMAKE_CURRENT_SOURCE_DIR}/assets)

if(RF3_IS_VITA)
  include("$ENV{VITASDK}/share/vita.cmake" REQUIRED)
  set(VITA_APP_NAME "Rogue Fable III")
  set(VITA_TITLEID "RF3PORT01")
  set(VITA_VERSION "${RF3_VITA_SFO_VERSION}")

  unset(VITA_PACK_VPK_FLAGS)
  unset(VITA_PACK_VPK_FLAGS CACHE)
  unset(VITA_MKSFOEX_FLAGS)
  unset(VITA_MKSFOEX_FLAGS CACHE)

  add_executable(rf3_game
    ${RF3_GAME_SRC}
    ${RF3_JS_INCLUDES}
    runtime/render_vita2d.c
    runtime/audio_vita.c
    third_party/stb_vorbis.c
    third_party/minimp3_impl.c
    platform/platform_vita.c
    vita/vita_runtime.c)
  target_include_directories(rf3_game PRIVATE runtime app third_party)
  target_compile_definitions(rf3_game PRIVATE __VITA_PORT__=1 NDEBUG RF3_RENDERER_HAS_BATCH=1)
  target_compile_options(rf3_game PRIVATE -O3 -fno-strict-aliasing -fno-exceptions)
  target_link_libraries(rf3_game
    qjs vita2d
    SceGxm_stub SceDisplay_stub SceCtrl_stub SceTouch_stub SceMotion_stub
    SceAudio_stub ScePower_stub SceAppUtil_stub SceCommonDialog_stub
    SceKernelDmacMgr_stub SceAppMgr_stub SceIofilemgr_stub SceSysmem_stub
    SceKernelThreadMgr_stub SceProcessmgr_stub SceRtc_stub
    m c -pthread)
  target_link_options(rf3_game PRIVATE
    -Wl,-q
    -Wl,--wrap=sceGxmBeginScene
    -Wl,--wrap=sceGxmEndScene
    -Wl,--wrap=sceGxmDisplayQueueAddEntry)

  vita_create_self(rf3_game.self rf3_game)

  # Stage clean LiveArea & game assets (excluding any OS metadata junk).
  file(REMOVE_RECURSE ${CMAKE_CURRENT_BINARY_DIR}/sce_sys_clean)
  file(COPY ${CMAKE_CURRENT_SOURCE_DIR}/sce_sys DESTINATION ${CMAKE_CURRENT_BINARY_DIR}/sce_sys_clean
       PATTERN ".DS_Store" EXCLUDE
       PATTERN "._*" EXCLUDE
       PATTERN "Thumbs.db" EXCLUDE
       PATTERN "desktop.ini" EXCLUDE)
  foreach(d images maps audio music)
    file(REMOVE_RECURSE ${CMAKE_CURRENT_BINARY_DIR}/assets/${d})
    file(COPY ${RF3_GAME_ASSETS}/${d} DESTINATION ${CMAKE_CURRENT_BINARY_DIR}/assets
         PATTERN ".DS_Store" EXCLUDE
         PATTERN "._*" EXCLUDE
         PATTERN "Thumbs.db" EXCLUDE
         PATTERN "desktop.ini" EXCLUDE)
  endforeach()
  file(COPY ${RF3_ASSETS}/font_atlas.bin DESTINATION ${CMAKE_CURRENT_BINARY_DIR}/assets)

  set(RF3_SHIM_ASSETS
      ${CMAKE_CURRENT_BINARY_DIR}/assets/prelude.js
      ${CMAKE_CURRENT_BINARY_DIR}/assets/zh83_catalog.js
      ${CMAKE_CURRENT_BINARY_DIR}/assets/zh83_messages.js
      ${CMAKE_CURRENT_BINARY_DIR}/assets/phaser.js)
  add_custom_command(
    OUTPUT ${RF3_SHIM_ASSETS}
    COMMAND ${CMAKE_COMMAND} -E make_directory ${CMAKE_CURRENT_BINARY_DIR}/assets
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
            ${RF3_PROJECT_ROOT}/runtime/js/prelude.js
            ${RF3_PROJECT_ROOT}/runtime/js/zh83_catalog.js
            ${RF3_PROJECT_ROOT}/runtime/js/zh83_messages.js
            ${RF3_PROJECT_ROOT}/runtime/js/phaser.js
            ${CMAKE_CURRENT_BINARY_DIR}/assets
    DEPENDS ${RF3_PROJECT_ROOT}/runtime/js/prelude.js
            ${RF3_PROJECT_ROOT}/runtime/js/zh83_catalog.js
            ${RF3_PROJECT_ROOT}/runtime/js/zh83_messages.js
            ${RF3_PROJECT_ROOT}/runtime/js/phaser.js
    COMMENT "Copying shim JS into the VPK assets"
    VERBATIM)
  add_custom_target(rf3_shim_assets DEPENDS ${RF3_SHIM_ASSETS})

  vita_create_vpk(rf3_game.vpk ${VITA_TITLEID} rf3_game.self
    VERSION ${VITA_VERSION}
    NAME "${VITA_APP_NAME}"
    FILE ${CMAKE_CURRENT_BINARY_DIR}/sce_sys_clean/sce_sys sce_sys
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/font_atlas.bin assets/font_atlas.bin
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/prelude.js assets/prelude.js
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/zh83_catalog.js assets/zh83_catalog.js
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/zh83_messages.js assets/zh83_messages.js
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/phaser.js assets/phaser.js
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/images assets/images
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/maps assets/maps
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/audio assets/audio
    FILE ${CMAKE_CURRENT_BINARY_DIR}/assets/music assets/music)
  if(TARGET rf3_game.vpk-vpk)
    add_dependencies(rf3_game.vpk-vpk rf3_shim_assets)
  endif()
else()
  add_executable(rf3_game
    ${RF3_GAME_SRC}
    ${RF3_JS_INCLUDES}
    runtime/render_sw.c
    runtime/audio_stub.c
    third_party/stb_vorbis.c
    third_party/minimp3_impl.c
    platform/platform_desktop.c
    desktop/host_runtime.c)
  target_include_directories(rf3_game PRIVATE runtime app third_party)
  target_compile_definitions(rf3_game PRIVATE __VITA_PORT__=0)
  target_compile_options(rf3_game PRIVATE -O2)
  target_link_libraries(rf3_game qjs m)
endif()
