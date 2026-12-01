import { safeHistoryResponse } from "@/lib/safe-history-http";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return safeHistoryResponse(request, id);
}
