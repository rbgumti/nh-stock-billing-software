import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { invokeWithAuth } from "@/lib/invokeWithAuth";

const CONNECTOR_ID = "microsoft_excel";

export default function MicrosoftExcelOAuthReturn() {
  const [message, setMessage] = useState("Finishing your Microsoft connection…");

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(window.location.search);
    window.history.replaceState(null, "", window.location.pathname);
    const notify = (type: "appUserConnectorOAuthComplete" | "appUserConnectorOAuthFailed", reason?: string, keepOpen = false) => {
      window.opener?.postMessage({ type, connectorId: CONNECTOR_ID, reason, keepOpen }, window.location.origin);
    };
    const closePopup = () => window.setTimeout(() => window.close(), 500);

    const fail = (reason: string, keepOpen = false) => {
      if (active) setMessage(reason);
      notify("appUserConnectorOAuthFailed", reason, keepOpen);
      if (!keepOpen) closePopup();
    };

    if (params.get("success") !== "true") {
      fail(params.get("error") || "Microsoft sign-in did not complete.");
      return () => { active = false; };
    }

    const code = params.get("code");
    if (!code && params.get("offline_access_allowed") === "false") {
      fail(
        "This connection cannot be used yet. A workspace admin must enable offline access for the Microsoft app connection.",
        true,
      );
      return () => { active = false; };
    }
    if (!code) {
      fail("Microsoft sign-in completed without a connection code.");
      return () => { active = false; };
    }

    void invokeWithAuth<{ ok?: boolean }>("microsoft-excel-oauth-complete", { body: { code } })
      .then(({ error }) => {
        if (error) throw error;
        if (active) setMessage("Microsoft account connected. This window will close shortly.");
        notify("appUserConnectorOAuthComplete");
        closePopup();
      })
      .catch((error: unknown) => {
        fail(error instanceof Error ? error.message : "Could not finish the Microsoft connection.");
      });

    return () => { active = false; };
  }, []);

  return (
    <main className="min-h-screen flex items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Microsoft Excel</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">{message}</p>
        </CardContent>
      </Card>
    </main>
  );
}