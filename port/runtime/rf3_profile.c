#include <string.h>
#include <stdlib.h>
#include "rf3_runtime.h"
#include "rf3_profile.h"

#define SLOTS 256
/* No resource pinning implied here: this is evidence about CPU requests, not a fence. */
typedef struct {
 int id;
 uint32_t used_serial;
 uint64_t logical, mapped;
 const void *address;
} tracked_t;
static tracked_t tex[SLOTS];
static rf3p_frame_stats_t frames;
static rf3p_resource_stats_t resources;
static struct {
 double begin, since, sums[RF3P_PHASES], totals[RF3P_WINDOW];
 uint32_t n, failed, over16, over33;
 int phase, open, trace, have_window;
} P;

static double elapsed(double now, double then) { return now >= then ? now - then : 0.0; }
void rf3p_reset(void)
{
 memset(&frames,0,sizeof frames); memset(&resources,0,sizeof resources);
 memset(&tex,0,sizeof tex); memset(&P,0,sizeof P);
}
void rf3p_frame_begin(uint32_t frame)
{
 frames.frame=frame;
 memset(frames.phase_ms,0,sizeof frames.phase_ms);
 P.begin=P.since=rf3_now_ms(); P.phase=RF3P_OTHER; P.open=1;
}
void rf3p_mark(int phase)
{
 if (!P.open || phase < 0 || phase >= RF3P_PHASES) return;
 double now=rf3_now_ms();
 frames.phase_ms[P.phase]+=elapsed(now,P.since); P.since=now; P.phase=phase;
}
int rf3p_current_phase(void) {return P.open ? P.phase : RF3P_OTHER;}
static int compare_double(const void *a,const void *b)
{
 double x=*(const double *)a,y=*(const double *)b;
 return (x>y)-(x<y);
}
void rf3p_frame_end(int failed)
{
 if(!P.open) return;
 double now=rf3_now_ms();
 frames.phase_ms[P.phase]+=elapsed(now,P.since);
 frames.total_ms=elapsed(now,P.begin); P.open=0;
 if(P.n==RF3P_WINDOW) {
  P.n=P.failed=P.over16=P.over33=0; memset(P.sums,0,sizeof P.sums);
 }
 P.totals[P.n++]=frames.total_ms; P.failed+=(failed!=0);
 P.over16+=(frames.total_ms>1000.0/60.0);P.over33+=(frames.total_ms>1000.0/30.0);
 for(int i=0;i<RF3P_PHASES;i++) P.sums[i]+=frames.phase_ms[i];
 frames.samples=P.n; frames.failed_frames=P.failed;
 frames.over_16ms=P.over16;frames.over_33ms=P.over33;
 /* Aggregates only every120 frames (or the first sample); no sort in the hot path. */
 /* M49: the n==1 refresh used to overwrite the finished 120-frame window with ONE frame,
  * so the device overlay showed a single (usually cheap) frame for 119 of every 120
  * frames. Only seed from the first frame before any full window exists. */
 if(P.n==RF3P_WINDOW || (P.n==1 && !P.have_window)) {
  if(P.n==RF3P_WINDOW){P.have_window=1;frames.windows++;}
  double sorted[RF3P_WINDOW],sum=0;
  memcpy(sorted,P.totals,P.n*sizeof(double));qsort(sorted,P.n,sizeof(double),compare_double);
  for(uint32_t i=0;i<P.n;i++) sum+=P.totals[i];
  frames.mean_ms=sum/P.n;frames.p95_ms=sorted[(P.n-1)*95/100];frames.max_ms=sorted[P.n-1];
  for(int i=0;i<RF3P_PHASES;i++) frames.phase_mean[i]=P.sums[i]/P.n;
 }
}
const rf3p_frame_stats_t *rf3p_frames(void) {return &frames;}
const rf3p_resource_stats_t *rf3p_resources(void) {return &resources;}
void rf3p_log_window(void)
{
 if(P.n!=RF3P_WINDOW) return;
 rf3_log("PERF43 n=%lu total=%.2f p95=%.2f max=%.2f input=%.2f state=%.2f step=%.2f begin=%.2f walk=%.2f flush=%.2f present=%.2f timers=%.2f retire=%.2f gpuWait=%.2f other=%.2f over16=%lu over33=%lu failed=%lu",
  (unsigned long)P.n,frames.mean_ms,frames.p95_ms,frames.max_ms,
  frames.phase_mean[RF3P_INPUT],frames.phase_mean[RF3P_STATE],frames.phase_mean[RF3P_STEP],
  frames.phase_mean[RF3P_BEGIN],frames.phase_mean[RF3P_WALK],frames.phase_mean[RF3P_FLUSH],
  frames.phase_mean[RF3P_PRESENT],frames.phase_mean[RF3P_TIMERS],frames.phase_mean[RF3P_RETIRE],frames.phase_mean[RF3P_GPU_WAIT],frames.phase_mean[RF3P_OTHER],
  (unsigned long)P.over16,(unsigned long)P.over33,(unsigned long)P.failed);
 rf3_log("RESOURCE43 serial=%lu submitted=%lu completed=%lu observed=%d live=%lu peakSlots=%lu rgbaKiB=%.0f mappedKiB=%.0f peakMappedKiB=%.0f create=%lu update=%lu destroy=%lu fail=%lu invalid=%lu retireUnconfirmed=%lu updateUnconfirmed=%lu sameFrameRetire=%lu waits=%lu waitMs=%.2f syncMode=%d",
  (unsigned long)resources.serial,(unsigned long)resources.submitted,(unsigned long)resources.completed,resources.completion_known,
  (unsigned long)resources.live,(unsigned long)resources.peak_live,(double)resources.logical_bytes/1024.0,
  (double)resources.mapped_bytes/1024.0,(double)resources.peak_mapped_bytes/1024.0,
  (unsigned long)resources.creates,(unsigned long)resources.updates,(unsigned long)resources.destroys,
  (unsigned long)resources.failures,(unsigned long)resources.invalid_ids,
  (unsigned long)resources.retire_unconfirmed,(unsigned long)resources.update_unconfirmed,
  (unsigned long)resources.same_frame_retire,(unsigned long)resources.sync_waits,resources.sync_wait_ms,resources.sync_mode);
}
void rf3p_resource_trace(int enabled) {P.trace=enabled!=0;}
void rf3p_sync_mode(int enabled) {resources.sync_mode=enabled!=0;}
void rf3p_render_begin(void) {resources.serial++; resources.render_open=1;}
void rf3p_render_submitted(void) {resources.submitted=resources.serial;resources.render_open=0;}
void rf3p_render_completed(void)
{
 resources.completed=resources.submitted;resources.completion_known=1;resources.completion_observations++;
}
void rf3p_render_completed_to(uint32_t serial)
{
 if(serial>resources.submitted)serial=resources.submitted;
 if(serial>resources.completed){resources.completed=serial;resources.completion_known=1;resources.completion_observations++;}
}
void rf3p_sync_wait(double ms) {resources.sync_waits++;resources.sync_wait_ms+=ms>0?ms:0;}
static tracked_t *lookup(int id)
{
 int slot=id&255;
 return id>0 && slot>0 && slot<SLOTS && tex[slot].id==id ? &tex[slot] : NULL;
}
int rf3p_resource_pending(int id)
{
 tracked_t *t=lookup(id);
 return t && t->used_serial>resources.completed;
}
int rf3p_need_sync(int id)
{
 return resources.sync_mode && !resources.render_open && rf3p_resource_pending(id);
}
void rf3p_texture_created(int id,int w,int h,size_t mapped,const void *address)
{
 int slot=id&255;
 if(id<=0 || slot<=0 || slot>=SLOTS || w<=0 || h<=0) {resources.invalid_ids++;return;}
 if(tex[slot].id) {resources.invalid_ids++;return;}
 tracked_t *t=&tex[slot];t->id=id;t->address=address;t->used_serial=0;
 t->logical=(uint64_t)(unsigned)w*(unsigned)h*4u;t->mapped=mapped;
 resources.creates++;resources.live++;resources.logical_bytes+=t->logical;resources.mapped_bytes+=t->mapped;
 resources.upload_bytes+=t->logical;
 if(resources.live>resources.peak_live)resources.peak_live=resources.live;
 if(resources.logical_bytes>resources.peak_logical_bytes)resources.peak_logical_bytes=resources.logical_bytes;
 if(resources.mapped_bytes>resources.peak_mapped_bytes)resources.peak_mapped_bytes=resources.mapped_bytes;
 if(P.trace)rf3_log("RES43 create id=%d address=%p frame=%lu w=%d h=%d mapped=%.0f",id,address,(unsigned long)resources.serial,w,h,(double)mapped);
}
void rf3p_texture_used(int id)
{
 tracked_t *t=lookup(id);if(t)t->used_serial=resources.serial;else resources.invalid_ids++;
}
void rf3p_texture_updated(int id)
{
 tracked_t *t=lookup(id);if(!t){resources.invalid_ids++;return;}
 resources.updates++;resources.upload_bytes+=t->logical;
 if(t->used_serial>resources.completed)resources.update_unconfirmed++;
 if(P.trace)rf3_log("RES43 update id=%d address=%p lastUse=%lu submitted=%lu completed=%lu observed=%d",id,t->address,(unsigned long)t->used_serial,(unsigned long)resources.submitted,(unsigned long)resources.completed,resources.completion_known);
}
void rf3p_texture_updated_async(int id)
{
 tracked_t *t=lookup(id);if(!t){resources.invalid_ids++;return;}
 t->used_serial=0;
 resources.updates++;resources.upload_bytes+=t->logical;
}
void rf3p_texture_destroyed(int id)
{
 tracked_t *t=lookup(id);if(!t){resources.invalid_ids++;return;}
 if(t->used_serial>resources.completed)resources.retire_unconfirmed++;
 if(resources.render_open && t->used_serial==resources.serial)resources.same_frame_retire++;
 if(P.trace)rf3_log("RES43 destroy id=%d address=%p lastUse=%lu submitted=%lu completed=%lu observed=%d",id,t->address,(unsigned long)t->used_serial,(unsigned long)resources.submitted,(unsigned long)resources.completed,resources.completion_known);
 resources.destroys++;resources.live--;resources.logical_bytes-=t->logical;resources.mapped_bytes-=t->mapped;
 memset(t,0,sizeof *t);
}
void rf3p_texture_destroyed_deferred(int id)
{
 tracked_t *t=lookup(id);if(!t){resources.invalid_ids++;return;}
 resources.destroys++;resources.live--;resources.logical_bytes-=t->logical;resources.mapped_bytes-=t->mapped;
 memset(t,0,sizeof *t);
}
void rf3p_texture_failed(void) {resources.failures++;}
void rf3p_texture_invalid(void) {resources.invalid_ids++;}
