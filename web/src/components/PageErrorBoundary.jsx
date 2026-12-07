import React from "react";
import { Button } from "@/components/ui/button";

/** Isolates one primary page so a render error leaves the rest of the shell usable. */
export class PageErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidUpdate(prev) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    const t = this.props.t || ((key) => key);
    return (
      <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-4 text-sm text-destructive">
        <p>{t("pageError")}</p>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="mt-3"
          onClick={() => this.setState({ error: null })}
        >
          {t("pageRetry")}
        </Button>
      </div>
    );
  }
}
