CC ?= gcc
CFLAGS ?= -std=c99 -O2 -Wall -Wextra -Werror -Iinclude
DIST_DIR := dist
OBJ := $(DIST_DIR)/sprout_qjs_core.o
LIB := $(DIST_DIR)/libsprout_qjs.a
TEST_BIN := $(DIST_DIR)/test_sprout_qjs

.PHONY: build check-headers test clean

build: $(LIB)

$(DIST_DIR):
	mkdir -p $(DIST_DIR)

$(OBJ): src/sprout_qjs_core.c include/sprout_qjs.h | $(DIST_DIR)
	$(CC) $(CFLAGS) -c src/sprout_qjs_core.c -o $(OBJ)

$(LIB): $(OBJ)
	ar rcs $(LIB) $(OBJ)

check-headers:
	$(CC) $(CFLAGS) -fsyntax-only include/sprout_qjs.h
	$(CC) $(CFLAGS) -fsyntax-only src/sprout_qjs_core.c
	$(CC) $(CFLAGS) -fsyntax-only jni/sprout_qjs_jni.c

$(TEST_BIN): tests/test_sprout_qjs.c $(LIB) include/sprout_qjs.h
	$(CC) $(CFLAGS) tests/test_sprout_qjs.c $(LIB) -o $(TEST_BIN)

test: $(TEST_BIN)
	./$(TEST_BIN)

clean:
	rm -rf $(DIST_DIR)
