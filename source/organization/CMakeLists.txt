add_library(agent_organization STATIC src/workflow.cpp)
target_include_directories(agent_organization PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_organization PUBLIC agent_orchestration PRIVATE agent_third_party)
set_target_properties(agent_organization PROPERTIES FOLDER "Source/Organization")
