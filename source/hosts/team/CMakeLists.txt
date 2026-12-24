add_library(agent_review_team STATIC src/review_team.cpp)
target_include_directories(agent_review_team PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(agent_review_team PUBLIC agent_organization PRIVATE agent_third_party)
if(AGENT_CORE_BUILD_ASSEMBLY)
    target_sources(agent_review_team PRIVATE src/team_plan.cpp)
    target_link_libraries(agent_review_team PUBLIC agent_assembly)
    target_compile_definitions(agent_review_team PUBLIC AGENT_HAS_ASSEMBLY=1)
endif()
set_target_properties(agent_review_team PROPERTIES FOLDER "Source/Hosts/Team")

add_executable(agent-team-demo src/main.cpp)
target_link_libraries(agent-team-demo PRIVATE agent_review_team agent_third_party)
set_target_properties(agent-team-demo PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    FOLDER "Source/Hosts/Team"
)

add_executable(agent-mixed-demo src/mixed_demo.cpp)
target_link_libraries(agent-mixed-demo PRIVATE agent_review_team agent_third_party)
set_target_properties(agent-mixed-demo PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    FOLDER "Source/Hosts/Team"
)
