import { Component, type ErrorInfo, type ReactNode } from "react";

interface PageErrorBoundaryProps {
  resetKey: string;
  children: ReactNode;
}

interface PageErrorBoundaryState {
  error: Error | null;
}

export class PageErrorBoundary extends Component<
  PageErrorBoundaryProps,
  PageErrorBoundaryState
> {
  state: PageErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PageErrorBoundaryState {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Kept silent in production; user sees structured recovery UI.
  }

  componentDidUpdate(prevProps: PageErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="mx-auto my-8 max-w-lg rounded-lg border border-destructive/40 bg-card p-6 text-xs shadow-card">
          <div className="text-sm font-semibold text-destructive">页面渲染发生异常</div>
          <p className="mt-2 break-words font-mono text-[11px] text-muted-foreground">
            {this.state.error.message || "未知渲染错误"}
          </p>
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90"
            >
              重试当前视图
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-8 rounded-md border border-border/80 bg-card px-3 text-foreground hover:bg-secondary"
            >
              刷新界面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
