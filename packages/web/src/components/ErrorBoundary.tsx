import { Component, type ReactNode } from "react";
import { ErrorState } from "./states.js";
import { Button } from "./ui/button.js";

interface State {
  error: Error | null;
}

/** Contains a render failure to one route instead of blanking the whole app. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <ErrorState
          art="error"
          title="This view failed to render"
          message={<span className="font-mono text-xs">{this.state.error.message}</span>}
          action={
            <Button variant="outline" size="sm" onClick={() => this.setState({ error: null })}>
              Reset view
            </Button>
          }
        />
      );
    }
    return this.props.children;
  }
}
