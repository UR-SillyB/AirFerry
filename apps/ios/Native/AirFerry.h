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

uint32_t airferry_zxing_abi_version(void);
int32_t airferry_zxing_track(int32_t *state, size_t words, int32_t op, int32_t count);
int airferry_zxing_decode_multi_y(
    const uint8_t *pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    const int32_t *hints,
    size_t hint_count,
    float margin_fraction,
    uint8_t **out_buffer,
    size_t *out_len);
void airferry_zxing_buffer_free(uint8_t *buffer);
