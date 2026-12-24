add_library(agent_connectors STATIC src/acp_endpoint.cpp src/process_win.cpp)
target_include_directories(agent_connectors PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_connectors PUBLIC agent_orchestration PRIVATE agent_third_party)
set_target_properties(agent_connectors PROPERTIES FOLDER "Source/Integrations")
