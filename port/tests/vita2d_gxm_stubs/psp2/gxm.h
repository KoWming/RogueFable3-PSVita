/* M58 host GXM stub matching installed VitaSDK psp2/gxm.h signatures for wrap/recovery unit tests. */
#ifndef RF3_M58_STUB_GXM_H
#define RF3_M58_STUB_GXM_H
#include <stdint.h>

typedef int SceGxmPrimitiveType;
typedef int SceGxmIndexFormat;
typedef int SceGxmPolygonMode;
typedef int SceGxmStencilFunc;
typedef int SceGxmStencilOp;
typedef struct SceGxmContext { int id; } SceGxmContext;
typedef struct SceGxmRenderTarget { int id; } SceGxmRenderTarget;
typedef struct SceGxmValidRegion { int xMin, yMin, xMax, yMax; } SceGxmValidRegion;
typedef struct SceGxmSyncObject { int id; } SceGxmSyncObject;
typedef struct SceGxmColorSurface { int id; } SceGxmColorSurface;
typedef struct SceGxmDepthStencilSurface { int id; } SceGxmDepthStencilSurface;
typedef struct SceGxmNotification { volatile unsigned int *address; unsigned int value; } SceGxmNotification;
typedef struct SceGxmVertexProgram { int id; } SceGxmVertexProgram;
typedef struct SceGxmFragmentProgram { int id; } SceGxmFragmentProgram;
typedef struct SceGxmProgramParameter { int id; } SceGxmProgramParameter;
typedef struct SceGxmTexture { int id; } SceGxmTexture;

enum {
	SCE_KERNEL_MEMBLOCK_TYPE_USER_RW = 1,
	SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR = 2,
	SCE_GXM_TEXTURE_FILTER_POINT = 3,
	SCE_GXM_TEXTURE_FILTER_LINEAR = 4,
	SCE_GXM_PRIMITIVE_TRIANGLES = 5,
	SCE_GXM_PRIMITIVE_TRIANGLE_STRIP = 6,
	SCE_GXM_INDEX_FORMAT_U16 = 0,
	SCE_GXM_POLYGON_MODE_TRIANGLE_FILL = 0,
	SCE_GXM_STENCIL_FUNC_NEVER=0, SCE_GXM_STENCIL_FUNC_EQUAL=0x04000000, SCE_GXM_STENCIL_FUNC_ALWAYS=0x0E000000,
	SCE_GXM_STENCIL_OP_KEEP=0, SCE_GXM_STENCIL_OP_ZERO=1, SCE_GXM_STENCIL_OP_REPLACE=2,
	SCE_GXM_MEMORY_ATTRIB_READ = 1,
	SCE_GXM_MEMORY_ATTRIB_WRITE = 2,
	SCE_GXM_MEMORY_ATTRIB_RW = 3,
	SCE_GXM_ERROR_UNINITIALIZED = (int)0x805B0000u,
	SCE_GXM_ERROR_INVALID_POINTER = (int)0x805B0004u,
	SCE_GXM_ERROR_WITHIN_SCENE = (int)0x805B0005u,
	SCE_GXM_ERROR_NOT_WITHIN_SCENE = (int)0x805B0006u,
	SCE_GXM_ERROR_RESERVE_FAILED = (int)0x805B000Bu,
	SCE_GXM_ERROR_DRIVER = (int)0x805B0017u
};

void sceGxmSetFrontStencilRef(SceGxmContext *,unsigned int);
void sceGxmSetBackStencilRef(SceGxmContext *,unsigned int);
void sceGxmSetFrontStencilFunc(SceGxmContext *,SceGxmStencilFunc,SceGxmStencilOp,SceGxmStencilOp,SceGxmStencilOp,unsigned char,unsigned char);
void sceGxmSetBackStencilFunc(SceGxmContext *,SceGxmStencilFunc,SceGxmStencilOp,SceGxmStencilOp,SceGxmStencilOp,unsigned char,unsigned char);
int sceGxmFinish(SceGxmContext *context);
int sceGxmDisplayQueueFinish(void);
volatile unsigned int *sceGxmGetNotificationRegion(void);
int sceGxmMapMemory(void *base, size_t size, int attr);
int sceGxmUnmapMemory(void *base);
void sceGxmSetVertexProgram(SceGxmContext *context, const SceGxmVertexProgram *program);
void sceGxmSetFragmentProgram(SceGxmContext *context, const SceGxmFragmentProgram *program);
int sceGxmReserveVertexDefaultUniformBuffer(SceGxmContext *context, void **uniformBuffer);
int sceGxmReserveFragmentDefaultUniformBuffer(SceGxmContext *context, void **uniformBuffer);
int sceGxmSetUniformDataF(void *uniformBuffer, const SceGxmProgramParameter *parameter,
                          unsigned int componentOffset, unsigned int componentCount,
                          const float *sourceData);
void sceGxmSetBackPolygonMode(SceGxmContext *context, SceGxmPolygonMode mode);
int sceGxmSetFragmentTexture(SceGxmContext *context, unsigned int textureIndex,
                             const SceGxmTexture *texture);
int sceGxmSetVertexStream(SceGxmContext *context, unsigned int streamIndex,
                          const void *streamData);
int sceGxmDraw(SceGxmContext *context, SceGxmPrimitiveType primType,
               SceGxmIndexFormat indexType, const void *indexData, unsigned int indexCount);

int __wrap_sceGxmBeginScene(SceGxmContext *context, unsigned int flags,
                            const SceGxmRenderTarget *renderTarget,
                            const SceGxmValidRegion *validRegion,
                            SceGxmSyncObject *vertexSyncObject,
                            SceGxmSyncObject *fragmentSyncObject,
                            const SceGxmColorSurface *colorSurface,
                            const SceGxmDepthStencilSurface *depthStencil);
int __wrap_sceGxmEndScene(SceGxmContext *context,
                          const SceGxmNotification *vertexNotification,
                          const SceGxmNotification *fragmentNotification);
int __wrap_sceGxmDisplayQueueAddEntry(SceGxmSyncObject *oldBuffer,
                                      SceGxmSyncObject *newBuffer,
                                      const void *callbackData);
#endif
