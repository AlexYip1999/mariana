add_library(agent_assembly src/capability_catalog.cpp)
target_include_directories(agent_assembly PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_assembly PUBLIC agent_runtime)
set_target_properties(agent_assembly PROPERTIES FOLDER "Source/Assembly")
