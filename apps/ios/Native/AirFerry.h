#include <stdint.h>
#include <stddef.h>
uint32_t airferry_native_abi_version(void);
void *airferry_receiver_create(uint64_t, uint64_t);
void airferry_receiver_destroy(void *);
uint64_t airferry_receiver_ingest(void *, const uint8_t *, size_t);
int32_t airferry_receiver_is_complete(const void *);
int32_t airferry_receiver_assemble(void *, uint8_t **, size_t *);
int32_t airferry_receiver_verify_final_stream(const void *, const uint8_t *, size_t);
void airferry_buffer_free(uint8_t *, size_t);
char *airferry_receiver_snapshot_json(const void *);
void airferry_free_string(char *);
