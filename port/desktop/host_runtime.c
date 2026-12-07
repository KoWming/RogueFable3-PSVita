// Desktop stand-in for vita/vita_runtime.c so the same sources build on the host.
#include <sys/stat.h>
#include <stdio.h>

void vita_runtime_init(void)
{
	mkdir("ux0-data", 0777);
}
