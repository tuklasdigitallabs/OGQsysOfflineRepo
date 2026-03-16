using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

internal static class Program
{
    private static readonly HttpClient Http = new();
    private static readonly Regex BranchCodeRx = new("^[A-Z0-9][A-Z0-9_-]{1,24}$", RegexOptions.Compiled);

    private static int Main()
    {
        Console.Title = "QSys Activation Tool (Standalone)";
        while (true)
        {
            Console.Clear();
            Console.WriteLine("============================================");
            Console.WriteLine("      QSys Activation Tool (Standalone)");
            Console.WriteLine("============================================");
            Console.WriteLine("1. Generate Keypair (RSA)");
            Console.WriteLine("2. Issue Activation Token (RS256)");
            Console.WriteLine("3. Authorize Branch Installation");
            Console.WriteLine("4. Exit");
            Console.WriteLine();
            Console.Write("Select option (1-4): ");
            var choice = (Console.ReadLine() ?? "").Trim();

            try
            {
                if (choice == "1") GenerateKeypair();
                else if (choice == "2") IssueToken();
                else if (choice == "3") AuthorizeBranch().GetAwaiter().GetResult();
                else if (choice == "4") return 0;
                else
                {
                    Console.WriteLine("Invalid choice.");
                    Pause();
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine();
                Console.WriteLine("Error: " + ex.Message);
                Pause();
            }
        }
    }

    private static void GenerateKeypair()
    {
        Console.Clear();
        Console.WriteLine("Generate Keypair (RSA 3072)");
        Console.WriteLine();

        var defaultOut = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "activation-keys"));
        var outDir = Ask("Output folder", defaultOut);
        Directory.CreateDirectory(outDir);

        using var rsa = RSA.Create(3072);

        var privatePem = rsa.ExportPkcs8PrivateKeyPem();
        var publicPem = rsa.ExportSubjectPublicKeyInfoPem();
        var publicJwk = ExportPublicJwk(rsa);

        var privatePath = Path.Combine(outDir, "private_key.pem");
        var publicPemPath = Path.Combine(outDir, "public_key.pem");
        var publicJwkPath = Path.Combine(outDir, "public_key.json");

        File.WriteAllText(privatePath, privatePem, new UTF8Encoding(false));
        File.WriteAllText(publicPemPath, publicPem, new UTF8Encoding(false));
        File.WriteAllText(publicJwkPath, JsonSerializer.Serialize(publicJwk, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(false));

        Console.WriteLine();
        Console.WriteLine("Generated:");
        Console.WriteLine("Private: " + privatePath);
        Console.WriteLine("Public PEM: " + publicPemPath);
        Console.WriteLine("Public JWK: " + publicJwkPath);
        Console.WriteLine();
        Console.WriteLine("Copy public_key.pem OR public_key.json to branch machine:");
        Console.WriteLine(@"C:\ProgramData\QSysLocal\activation\");
        Pause();
    }

    private static void IssueToken()
    {
        Console.Clear();
        Console.WriteLine("Issue Activation Token (RS256)");
        Console.WriteLine();

        var defaultPriv = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "activation-keys", "private_key.pem"));
        var privateKeyPath = AskRequired("Private key path", defaultPriv);
        if (!File.Exists(privateKeyPath))
            throw new InvalidOperationException("Private key file not found.");

        var installId = AskRequired("Install ID", "");
        var branchCode = AskRequired("Branch code (e.g. MOA)", "").ToUpperInvariant();
        if (!BranchCodeRx.IsMatch(branchCode))
            throw new InvalidOperationException("Invalid branch code format.");
        if (branchCode == "DEV" || branchCode == "UNASSIGNED")
            throw new InvalidOperationException("Branch code DEV/UNASSIGNED is reserved and not allowed.");

        var licenseId = AskRequired("License ID", "");
        var branchName = Ask("Branch name (optional)", "");
        var issuer = Ask("Issuer", "provider");
        var daysText = Ask("Validity days", "365");
        if (!int.TryParse(daysText, out var days) || days <= 0)
            throw new InvalidOperationException("Validity days must be a positive integer.");

        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var expires = DateTimeOffset.UtcNow.AddDays(days).ToUnixTimeMilliseconds();

        var payload = new ActivationPayload
        {
            typ = "QSYS_ACTIVATION",
            alg = "RS256",
            installId = installId,
            branchCode = branchCode,
            branchName = branchName,
            licenseId = licenseId,
            issuer = issuer,
            issuedAt = now,
            expiresAt = expires,
        };

        var payloadJson = JsonSerializer.Serialize(payload);
        var payloadBytes = Encoding.UTF8.GetBytes(payloadJson);
        var payloadB64 = ToBase64Url(payloadBytes);

        using var rsa = RSA.Create();
        rsa.ImportFromPem(File.ReadAllText(privateKeyPath));
        var sig = rsa.SignData(payloadBytes, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var token = payloadB64 + "." + ToBase64Url(sig);

        Console.WriteLine();
        Console.WriteLine("Activation token:");
        Console.WriteLine(token);
        Console.WriteLine();
        Console.WriteLine("Payload:");
        Console.WriteLine(JsonSerializer.Serialize(payload, new JsonSerializerOptions { WriteIndented = true }));
        Pause();
    }

    private static async Task AuthorizeBranch()
    {
        Console.Clear();
        Console.WriteLine("Authorize Branch Installation");
        Console.WriteLine();

        var baseUrl = Ask("Branch server URL", "http://127.0.0.1:3000");
        var token = AskRequired("Activation token", "");
        var activate = await PostTokenAsync(baseUrl.TrimEnd('/') + "/api/provider/activate", token);
        Console.WriteLine();
        Console.WriteLine("Activate endpoint HTTP " + activate.statusCode);
        Console.WriteLine(string.IsNullOrWhiteSpace(activate.body) ? "(empty response)" : activate.body);

        if (activate.statusCode == 409)
        {
            var renew = await PostTokenAsync(baseUrl.TrimEnd('/') + "/api/provider/renew", token);
            Console.WriteLine();
            Console.WriteLine("Renew endpoint HTTP " + renew.statusCode);
            Console.WriteLine(string.IsNullOrWhiteSpace(renew.body) ? "(empty response)" : renew.body);
        }

        Pause();
    }

    private static async Task<(int statusCode, string body)> PostTokenAsync(string endpoint, string token)
    {
        var json = JsonSerializer.Serialize(new { token });
        using var req = new HttpRequestMessage(HttpMethod.Post, endpoint);
        req.Content = new StringContent(json, Encoding.UTF8, "application/json");
        req.Headers.Accept.Clear();
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var res = await Http.SendAsync(req);
        var body = await res.Content.ReadAsStringAsync();
        return ((int)res.StatusCode, body);
    }

    private static object ExportPublicJwk(RSA rsa)
    {
        var p = rsa.ExportParameters(false);
        return new
        {
            kty = "RSA",
            alg = "RS256",
            use = "sig",
            n = ToBase64Url(p.Modulus ?? Array.Empty<byte>()),
            e = ToBase64Url(p.Exponent ?? Array.Empty<byte>()),
        };
    }

    private static string Ask(string label, string defaultValue)
    {
        Console.Write($"{label}{(string.IsNullOrWhiteSpace(defaultValue) ? "" : $" [{defaultValue}]")}: ");
        var v = (Console.ReadLine() ?? "").Trim();
        return string.IsNullOrWhiteSpace(v) ? defaultValue : v;
    }

    private static string AskRequired(string label, string defaultValue)
    {
        while (true)
        {
            var v = Ask(label, defaultValue);
            if (!string.IsNullOrWhiteSpace(v)) return v;
            Console.WriteLine("This field is required.");
        }
    }

    private static string ToBase64Url(byte[] bytes)
        => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static void Pause()
    {
        Console.WriteLine();
        Console.Write("Press Enter to continue...");
        Console.ReadLine();
    }

    private sealed class ActivationPayload
    {
        public string typ { get; set; } = "";
        public string alg { get; set; } = "";
        public string installId { get; set; } = "";
        public string branchCode { get; set; } = "";
        public string branchName { get; set; } = "";
        public string licenseId { get; set; } = "";
        public string issuer { get; set; } = "";
        public long issuedAt { get; set; }
        public long expiresAt { get; set; }
    }
}
