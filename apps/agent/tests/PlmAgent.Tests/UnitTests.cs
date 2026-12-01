using System.Text;
using System.Text.Json.Nodes;
using PlmAgent.Core;
using Xunit;

namespace PlmAgent.Tests;

public class PhysCadFileTests
{
    [Theory]
    [InlineData("AB00003_01.004.physcad", "AB00003", "01", 4)]
    [InlineData(@"C:\work\ab00003_a.12.PHYSCAD", "AB00003", "A", 12)]
    [InlineData("/home/x/IT0001_02.001.physcad", "IT0001", "02", 1)]
    public void ParsesBaselineNames(string name, string number, string rev, int seq)
    {
        var p = PhysCadFile.ParseBaselineFileName(name)!;
        Assert.Equal((number, rev, seq), (p.Number, p.Rev, p.Seq));
    }

    [Fact]
    public void RejectsOtherNames() => Assert.Null(PhysCadFile.ParseBaselineFileName("bracket.physcad"));

    [Fact]
    public void BaselineFileNames()
    {
        Assert.Equal("AB00042_01.003.physcad", PhysCadFile.BaselineFileName("AB00042", "01", 3, "numeric"));
        Assert.Equal("AB00042_B.7.physcad", PhysCadFile.BaselineFileName("AB00042", "B", 7, "letters"));
    }

    [Fact]
    public void FindsAndRewritesLinks()
    {
        var doc = FakePhysCad.Doc("asm", "AB00001_01.002.physcad", "AB00002_01.001.physcad");
        Assert.Equal(new[] { "AB00001_01.002.physcad", "AB00002_01.001.physcad" }, PhysCadFile.LinkedFileNames(doc));
        var folder = Path.Combine(Path.GetTempPath(), "ws");
        var rewritten = JsonNode.Parse(PhysCadFile.RewriteLinkPaths(doc, folder))!;
        var paths = rewritten["features"]!.AsArray().Where(f => (string?)f!["type"] == "import").Select(f => (string)f!["link"]!["path"]!).ToList();
        Assert.Equal(new[] { Path.Combine(folder, "AB00001_01.002.physcad"), Path.Combine(folder, "AB00002_01.001.physcad") }, paths);
        // Everything else is kept.
        Assert.Equal("box", (string?)rewritten["features"]![0]!["type"]);
    }

    [Fact]
    public void NormalizesServerUrls()
    {
        Assert.Equal("http://192.168.1.106:8490", ApiClient.NormalizeServer(" 192.168.1.106:8490/ "));
        Assert.Equal("https://plm.example.com", ApiClient.NormalizeServer("https://plm.example.com/"));
        Assert.True(ApiClient.SameServer("http://Host:1", "host:1/"));
    }
}

public class PictureTests
{
    static PhysCad Make(FakePhysCad fake) => new(new McpClient(fake.Port))
    {
        PictureRetryDelay = TimeSpan.FromMilliseconds(10), IdlePollDelay = TimeSpan.FromMilliseconds(10), MaxIdleWait = TimeSpan.FromSeconds(5),
    };

    [Fact]
    public async Task TakesThePictureFirstAfterPhysCadIsIdle()
    {
        using var fake = new FakePhysCad { BusyAnswers = 3 };
        var dir = Directory.CreateTempSubdirectory("plm-pic-").FullName;
        var files = await Make(fake).ExportDerived(dir, "AB00001_01.001");
        Assert.Equal(new[] { "glb", "png", "step" }, files.Keys.OrderBy(k => k));
        lock (fake.Calls)
        {
            Assert.Equal(4, fake.Calls.Count(c => c == "engine_tasks"));
            Assert.True(fake.Calls.IndexOf("view_capture") < fake.Calls.IndexOf("file_exportStep"));
        }
    }

    [Fact]
    public async Task RetriesAnEmptyCaptureOnce()
    {
        using var fake = new FakePhysCad { EmptyCaptures = 1 };
        var log = new List<string>();
        var png = await Make(fake).CapturePicture(log.Add);
        Assert.NotNull(png);
        Assert.Single(log, l => l.Contains("returned no image") && l.Contains("attempt 1"));
    }

    [Fact]
    public async Task WaitsForBodiesWhenTheDocumentIsntReadyYet()
    {
        using var fake = new FakePhysCad { NoBodies = 3 };
        var dir = Directory.CreateTempSubdirectory("plm-pic-").FullName;
        var log = new List<string>();
        var files = await Make(fake).ExportDerived(dir, "AB00001_02.001", log.Add);
        Assert.Equal(new[] { "glb", "png", "step" }, files.Keys.OrderBy(k => k));
        Assert.Contains(log, l => l.Contains("no bodies to export") && l.Contains("attempt 1"));
    }

    [Fact]
    public async Task WaitForBodiesGivesUpAfterItsTimeLimit()
    {
        using var fake = new FakePhysCad { NoBodies = 1000 };
        Assert.False(await Make(fake).WaitForBodies(TimeSpan.FromMilliseconds(100)));
    }

    [Fact]
    public async Task GivesUpAfterTwoEmptyCaptures()
    {
        using var fake = new FakePhysCad { EmptyCaptures = 2 };
        var dir = Directory.CreateTempSubdirectory("plm-pic-").FullName;
        var log = new List<string>();
        var files = await Make(fake).ExportDerived(dir, "AB00001_01.001", log.Add);
        Assert.False(files.ContainsKey("png"));
        Assert.True(files.ContainsKey("glb"));
        Assert.Equal(2, log.Count(l => l.Contains("returned no image")));
    }
}

public class StepImportToolTests
{
    static JsonObject Tool(string name, string? description = null, params string[] props)
    {
        var p = new JsonObject();
        foreach (var x in props) p[x] = new JsonObject();
        return new JsonObject { ["name"] = name, ["description"] = description, ["inputSchema"] = new JsonObject { ["type"] = "object", ["properties"] = p } };
    }

    [Fact]
    public void PrefersAKnownName()
    {
        var found = PhysCad.FindStepImport([Tool("mesh_importStl", "Import an STL", "path"), Tool("file_import", "Import a file", "path", "format")]);
        Assert.Equal(("file_import", "path", true), found);
    }

    [Fact]
    public void FallsBackToAnyImportToolThatMentionsStep()
    {
        var found = PhysCad.FindStepImport([Tool("document_addToFile", "Add a PhysCAD file", "path"), Tool("geometry_importCad", "Import STEP or IGES geometry", "file")]);
        Assert.Equal(("geometry_importCad", "file", false), found);
    }

    [Fact]
    public void NoneWhenThereIsNoImport()
    {
        Assert.Null(PhysCad.FindStepImport([Tool("document_addToFile", "Add a PhysCAD file (linked)", "path"), Tool("file_exportStep", "Export STEP", "path")]));
        // An import tool with no file argument can't be used.
        Assert.Null(PhysCad.FindStepImport([Tool("file_import", "Import STEP", "url")]));
    }
}

public class McpTests
{
    [Fact]
    public async Task ReadsTheMatchingSseEvent()
    {
        var sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n" +
                  "data: {\"jsonrpc\":\"2.0\",\"id\":7,\n" + "data: \"result\":{\"x\":1}}\n\n";
        var node = await McpClient.ReadSse(new MemoryStream(Encoding.UTF8.GetBytes(sse)), 7);
        Assert.Equal(1, (int)node!["result"]!["x"]!);
    }

    [Fact]
    public async Task TalksToAnMcpServer()
    {
        using var fake = new FakePhysCad();
        var dir = Directory.CreateTempSubdirectory().FullName;
        var pc = new PhysCad(new McpClient(fake.Port));
        Assert.True(await pc.IsRunning());
        var path = Path.Combine(dir, "IT0001_01.001.physcad");
        await pc.CreateNew(path, "IT0001 - TEST");
        Assert.True(File.Exists(path));
        Assert.True(PhysCad.SamePath(path, (await pc.ActiveFile())!));
        var files = await pc.ExportDerived(Path.Combine(dir, "out"), "IT0001_01.001");
        Assert.Equal(new[] { "glb", "png", "step" }, files.Keys.OrderBy(k => k));
    }

    [Theory]
    [InlineData("{\"__image\":\"data:image/png;base64,PNG\"}")]
    [InlineData("\"data:image/png;base64,PNG\"")]
    [InlineData("{\"image\":{\"data\":\"PNG\",\"mimeType\":\"image/png\"}}")]
    [InlineData("{\"result\":{\"png\":\"PNG\"}}")]
    [InlineData("\"{\\\"__image\\\":\\\"data:image/png;base64,PNG\\\"}\"")]
    public void FindsPicturesInAnyShape(string json)
    {
        var node = JsonNode.Parse(json.Replace("PNG", FakePhysCad.Png));
        var bytes = PhysCad.FindImage(node);
        Assert.NotNull(bytes);
        Assert.Equal(0x89, bytes![0]); // PNG signature
    }

    [Fact]
    public void NoPictureIsNull() => Assert.Null(PhysCad.FindImage(JsonNode.Parse("{\"ok\":true}")));

    [Fact]
    public async Task ReportsPhysCadNotRunning()
    {
        var pc = new PhysCad(new McpClient(1));
        Assert.False(await pc.IsRunning());
    }
}

public class LocalServerTests
{
    [Fact]
    public async Task ASecondLaunchAsksTheRunningAgentToShowItself()
    {
        var root = Directory.CreateTempSubdirectory().FullName;
        Environment.SetEnvironmentVariable("PLM_AGENT_HOME", Path.Combine(root, "home"));
        using var agent = new AgentService(new AgentConfig { Workspace = Path.Combine(root, "ws") }, new PhysCad(new McpClient(1)));
        var port = 47900 + Random.Shared.Next(90);
        using var server = LocalServer.TryStart(agent, port)!;
        var shown = new TaskCompletionSource();
        server.ShowRequested += () => shown.TrySetResult();
        Assert.True(await LocalServer.IsRunning(port));
        Assert.True(await LocalServer.ShowRunning(port));
        await shown.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Null(LocalServer.TryStart(agent, port)); // single instance
    }
}
