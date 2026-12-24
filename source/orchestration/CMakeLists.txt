add_library(agent_orchestration src/agent_endpoint.cpp src/agent_world.cpp src/entity_store.cpp)
target_include_directories(agent_orchestration PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_orchestration PUBLIC agent_runtime)
set_target_properties(agent_orchestration PROPERTIES FOLDER "Source/Orchestration")
