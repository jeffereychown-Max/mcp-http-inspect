# Example prompts for mcp-http-inspect

## Basic requests

```
GET https://api.github.com/repos/torvalds/linux. Tell me about the response.
```

```
GET https://api.github.com/zen with header User-Agent: my-cli. Show me the body.
```

## Mutation (requires allow_mutations)

```
POST https://httpbin.org/post with body '{"hello":"world"}' and Content-Type: application/json.
(use allow_mutations: true)
```

## Compare responses

```
Compare https://example.com/v1/api/users and https://example.com/v2/api/users.
What changed in the response shape?
```

## CORS inspection

```
Inspect CORS for https://api.openai.com/v1/models from origin https://localhost:3000.
Would a browser allow it?
```

```
Check CORS for a POST request from https://mysite.com to https://api.stripe.com/v1/charges with headers Authorization and Content-Type.
```

## JWT decoding

```
Decode this Authorization header: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature
```

```
Verify this Bearer token's signature using secret "my-secret":
Authorization: Bearer <token>
```

## Status code explanation

```
What does HTTP 429 mean and how should I handle it?
```

```
Why am I getting 413? What's the standard cause?
```

## Composing tools

```
1. GET https://api.openai.com/v1/models without any auth.
2. Explain the resulting status code.
3. Then GET it again with Authorization: Bearer dummy.
4. Compare the two responses.
```
