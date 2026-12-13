1. Find how the project already tests things (look for a test folder, *.test.*, *_test.*, pytest, go test) and copy that style.
2. Test what the code promises: normal input, an edge case (empty, zero, very large) and one error case.
3. Keep each test small and named after the behaviour it checks.
4. Run the tests. If one fails, decide whether the test or the code is wrong before changing either.
